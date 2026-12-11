"""Durable, user-triggered publishing jobs across supported social platforms."""
import copy
import hashlib
import io
from functools import lru_cache
import json
import os
import queue
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import uuid
from pathlib import Path
from urllib.parse import quote, urlsplit

from batch import EVENT, digest, require, timestamp
from draft_bridge import ego_browser, find_entry, open_asset, prepare_request
from platform_copy import default_copy, validate_copy, PLATFORM_ORDER, PLATFORM_NAMES, PLATFORM_LIMITS, source_credit, clean_part
from publication_history import aggregate, publish_targets, retain_media, verified_asset, MEDIA_FIELDS, instant

PROJECT = Path(__file__).resolve().parents[1]
PLATFORMS = set(PLATFORM_ORDER)
BUSY = {"queued", "preparing", "publishing"}
FINAL_LOCK = {"published", "uncertain"}
STATES = BUSY | FINAL_LOCK | {"ready", "login", "user_editing", "blocked", "error", "cancelled"}
RETRYABLE = {"error", "login", "user_editing", "blocked", "cancelled"}
MAX_JOB_BYTES = 512000  # Durable entry/media snapshots; the HTTP request limit remains 120000.
MAX_WORKSPACE_BYTES = 8 * 1024 * 1024
WORKSPACE_STATES = {"running", "closed", "waiting_user", "cleanup_pending"}

RESULT_HOSTS = {
    "x": {"x.com", "www.x.com"},
    "xhs": {"www.xiaohongshu.com", "creator.xiaohongshu.com"},
    "douyin": {"www.douyin.com", "creator.douyin.com"},
    "kuaishou": {"www.kuaishou.com", "cp.kuaishou.com"},
    "bilibili": {"www.bilibili.com", "member.bilibili.com", "b23.tv"},
    "channels": {"channels.weixin.qq.com"},
}


def result_url(platform, value):
    if not isinstance(value, str) or len(value) > 2048 or re.search(r"[\x00-\x20\\]", value):
        return None
    try:
        parsed = urlsplit(value)
        if parsed.scheme == "https" and parsed.netloc in RESULT_HOSTS.get(platform, set()) and parsed.path.startswith("/"):
            return value
    except ValueError:
        pass
    return None


@lru_cache(maxsize=128)
def _animated_gif(archive, name, expected):
    from PIL import Image
    with open_asset(archive, name) as source:
        data = source.read()
    require(hashlib.sha256(data).hexdigest() == expected, "动图校验失败，请重新准备。")
    with Image.open(io.BytesIO(data)) as picture:
        return getattr(picture, "n_frames", 1) > 1


def available_platforms(entry, archives=None, edition=None):
    media = entry.get("media") or {}
    video = bool(media.get("preview_video") or media.get("type") == "video")
    if not video and media.get("type") == "gif" and archives and edition:
        archive, _, assets = find_entry(Path(archives), edition[:10], entry["id"], edition)
        video = _animated_gif(str(archive), media["path"], assets[media["path"]])
    return list(PLATFORM_ORDER if video else PLATFORM_ORDER[:2])


def atomic_json(file, value):
    file.parent.mkdir(parents=True, exist_ok=True)
    pending = file.with_suffix(".tmp")
    with pending.open("w", encoding="utf-8") as output:
        json.dump(value, output, ensure_ascii=False, separators=(",", ":"))
        output.flush()
        os.fsync(output.fileno())
    os.replace(pending, file)

def identity(edition, event):
    require(isinstance(event, str) and EVENT.fullmatch(event), "选题标识无效。")
    require(isinstance(edition, str) and len(edition) <= 50, "选题版本无效。")
    return timestamp(edition).date().isoformat()

def job_state(job):
    if job.get("workspace", {}).get("state") == "running":
        return "running"
    values = [item["state"] for item in job["platforms"].values()]
    if any(state in BUSY for state in values):
        return "running"
    if all(state == "published" for state in values):
        return "completed"
    if all(state == "ready" for state in values):
        return "ready"
    if all(state == "cancelled" for state in values):
        return "cancelled"
    return "partial" if any(state in {"ready", "published"} for state in values) else "error"

def workspace_status(value):
    if not isinstance(value, dict) or value.get("state") not in WORKSPACE_STATES:
        return None
    result = {"state": value["state"]}
    if isinstance(value.get("message"), str) and value["message"]:
        result["message"] = value["message"][:300]
    return result

def public_job(job, record=None):
    result = {key: copy.deepcopy(job[key]) for key in ("id", "event", "edition", "intent", "state", "platforms", "updated_at")}
    result["publish_targets"] = record["publish_targets"] if record else publish_targets(job)
    result["completed"] = bool(record and record["completed"])
    if record is not None:
        result["record"] = record
    workspace = workspace_status(job.get("workspace"))
    if workspace:
        result["workspace"] = workspace
    return result

def archive_entry(archives, edition, event):
    day = identity(edition, event)
    return find_entry(archives, day, event, edition)[1]


def _native_covers(source, cache, *, prefix, max_height=1440):
    """Contain all original edges within the platform's verified native limits."""
    from PIL import Image, ImageOps

    source, cache = Path(source), Path(cache)
    fingerprint = digest(source)
    variants = {"vertical": (3, 4), "horizontal": (4, 3)}
    targets = {direction: cache / f"{fingerprint}-{prefix}-cover-v1-{direction}-{ratio[0]}x{ratio[1]}.png"
               for direction, ratio in variants.items()}
    pending_variants = []
    for direction, target in targets.items():
        try:
            with Image.open(target) as cached:
                width, height = cached.size
                x, y = variants[direction]
                require(cached.format == "PNG" and width * y == height * x and max(width, height) <= 1440 and height <= max_height,
                        "封面缓存格式无效。")
                cached.verify()
        except (OSError, ValueError, SyntaxError):
            pending_variants.append(direction)
    if pending_variants:
        cache.mkdir(parents=True, exist_ok=True)
        with Image.open(source) as original:
            picture = ImageOps.exif_transpose(original).convert("RGBA")
        for direction in pending_variants:
            x, y = variants[direction]
            # Exact integer aspect ratio, with no source enlargement. Only large
            # images shrink; the added canvas keeps all four edges and attribution.
            unit = min(max((picture.width + x - 1) // x, (picture.height + y - 1) // y), 1440 // max(x, y), max_height // y)
            size = (x * unit, y * unit)
            contained = picture.copy()
            contained.thumbnail(size, Image.Resampling.LANCZOS)
            canvas = Image.new("RGB", size, (0, 0, 0))
            position = ((size[0] - contained.width) // 2, (size[1] - contained.height) // 2)
            canvas.paste(contained, position, contained.getchannel("A"))
            target = targets[direction]
            pending = target.with_suffix(".tmp")
            try:
                canvas.save(pending, format="PNG")
                os.replace(pending, target)
            finally:
                pending.unlink(missing_ok=True)
    return {"cover_file_" + direction: str(target) for direction, target in targets.items()}


def douyin_covers(source, cache):
    return _native_covers(source, cache, prefix="dy")


def channels_covers(source, cache):
    # The native Channels cropper reduces any upload taller than 1080 px.
    # Prepare this size ourselves so the complete PNG still matches its pixels.
    return _native_covers(source, cache, prefix="channels", max_height=1080)


def bilibili_cover(source, cache):
    """Contain the original in the common safe area of Bilibili's 4:3/16:9 crops."""
    from PIL import Image, ImageOps

    source, cache = Path(source), Path(cache)
    target = cache / f"{digest(source)}-bili-cover-v1-safe-4x3.png"
    try:
        with Image.open(target) as cached:
            width, height = cached.size
            require(cached.format == "PNG" and width * 3 == height * 4
                    and width % 16 == 0 and max(width, height) <= 1440, "封面缓存格式无效。")
            cached.verify()
        return {"cover_file_horizontal": str(target),
                "cover_layout": {"kind": "bilibili-shared-4x3-16x9-v1",
                                 "source_sha256": digest(source), "sha256": digest(target),
                                 "width": width, "height": height}}
    except (OSError, ValueError, SyntaxError):
        pass
    cache.mkdir(parents=True, exist_ok=True)
    with Image.open(source) as original:
        picture = ImageOps.exif_transpose(original).convert("RGBA")
    # 16u × 12u is a 4:3 canvas. Its centered 16u × 9u region survives
    # the native 16:9 crop too; portrait and square sources keep all edges.
    unit = min(max((picture.width + 15) // 16, (picture.height + 8) // 9), 90)
    size, safe_size = (16 * unit, 12 * unit), (16 * unit, 9 * unit)
    picture.thumbnail(safe_size, Image.Resampling.LANCZOS)
    canvas = Image.new("RGB", size, (0, 0, 0))
    canvas.paste(picture, ((size[0] - picture.width) // 2, (size[1] - picture.height) // 2),
                 picture.getchannel("A"))
    pending = target.with_suffix(".tmp")
    try:
        canvas.save(pending, format="PNG")
        os.replace(pending, target)
    finally:
        pending.unlink(missing_ok=True)
    return {"cover_file_horizontal": str(target),
            "cover_layout": {"kind": "bilibili-shared-4x3-16x9-v1",
                             "source_sha256": digest(source), "sha256": digest(target),
                             "width": size[0], "height": size[1]}}


def media_for_job(archives, cache, job):
    key = (job["edition"][:10], job["event"], job["edition"])
    link = f"xpicks-draft://compose/{key[0]}/{key[1]}?edition={quote(key[2], safe='')}&source={job['source_nonce']}"
    try:
        original = prepare_request(link, archives, cache)
        archive, entry, assets = find_entry(archives, *key)
    except (ValueError, OSError):
        # Historical jobs own a verified snapshot; no browser/client input can
        # substitute a different entry or a filesystem path.
        entry = copy.deepcopy(job.get("entry_snapshot"))
        require(isinstance(entry, dict), "本机没有保存这条选题的原始内容。")
        archive, assets = None, {}
        saved = job.get("media_assets") or {}
        media = entry.get("media") or {}
        history = cache.parent / "history-media"
        for field in MEDIA_FIELDS:
            name = media.get(field)
            if not isinstance(name, str):
                continue
            source = verified_asset(history, saved.get(name))
            require(source is not None, "这条历史选题的素材不可用，请重新准备原始选题。")
            target = cache / Path(name).name
            require(re.fullmatch(r"[a-f0-9]{64}\.(?:mp4|png|jpe?g|gif)", target.name), "历史素材标识无效。")
            require(source.stem == target.stem, "历史素材指纹不一致。")
            if not target.is_file() or digest(target) != source.stem:
                shutil.copyfile(source, target)
            assets[name] = source.stem
        name = media.get("preview_video") or media.get("path")
        target = cache / Path(name).name if name else None
        mime = {".mp4": "video/mp4", ".png": "image/png", ".jpg": "image/jpeg",
                ".jpeg": "image/jpeg", ".gif": "image/gif"}
        require(not media or target is not None, "这条历史选题没有可用素材。")
        original = {"media_file": str(target) if target else None,
                    "mime": mime.get(target.suffix.lower()) if target else None}
    cover = None
    media = entry["media"]
    if media:
        name = media["path"] if media.get("preview_video") else media.get("poster")
        if name:
            target = cache / Path(name).name
            if not target.is_file() or digest(target) != assets[name]:
                require(archive is not None, "历史封面不可用，请重新准备。")
                with open_asset(archive, name) as source:
                    data = source.read()
                require(hashlib.sha256(data).hexdigest() == assets[name], "封面校验失败，请重新准备。")
                target.write_bytes(data)
            cover = str(target)
    converted_gif = None
    if original["mime"] == "image/gif" and any(p != "x" for p in job["requested"]):
        converted_gif = compatible_gif(Path(original["media_file"]), cache)
    result = {}
    for platform in job["requested"]:
        part = job["copy"][platform]
        data = {"text": part["body"], "media_file": original["media_file"], "mime": original["mime"],
                "cover_file": cover, "draft_key": "/".join(key)}
        if platform != "x":
            data.update(title=part["title"], tags=part["tags"],
                        ai_generated=(entry.get("media") or {}).get("ai_generated") is True or entry["id"] == "salesforce-blip3d-chair-pbr-dec07")
            if converted_gif:
                data["media_file"], data["mime"] = converted_gif
        if platform == "xhs" and not data["media_file"]:
            data["media_file"] = str(text_card(cache, part))
            data["mime"] = "image/png"
        if platform in PLATFORM_ORDER[2:]:
            require(data["media_file"] and data["mime"] == "video/mp4", PLATFORM_NAMES[platform] + "需要视频素材，请选择带视频的选题。")
            data.update(source_credit(entry))
            # Keep source metadata for native attribution fields, never append
            # a social source URL to caption text on legacy or modern entries.
            data["source_in_caption"] = False
            if platform == "douyin" and cover:
                data.update(douyin_covers(cover, cache))
            if platform == "channels" and cover:
                data.update(channels_covers(cover, cache))
            if platform == "bilibili" and cover:
                data.update(bilibili_cover(cover, cache))
            if platform == "bilibili":
                source_url = data["source_url"]
                if len(source_url) > 200:
                    alternate = (entry.get("showcase") or {}).get("post")
                    if isinstance(alternate, str) and len(alternate) <= 200:
                        data["source_url"] = source_credit({"media": {"source": alternate}})["source_url"]
                require(data["source_url"] and len(data["source_url"]) <= 200, "B站转载须有可核实且不超过200字的素材来源。")
        result[platform] = data
    return result

def text_card(cache, part):
    from PIL import Image, ImageDraw, ImageFont
    fingerprint = hashlib.sha256(json.dumps(part, ensure_ascii=False).encode()).hexdigest()
    target = cache / (fingerprint + "-note.png")
    if target.is_file():
        return target
    fonts = Path(os.environ.get("WINDIR", "C:/Windows")) / "Fonts"
    fontfile = next((p for p in (fonts / "msyh.ttc", fonts / "simhei.ttf") if p.is_file()), None)
    require(fontfile, "本机缺少中文字体，暂时无法生成图文封面。")
    canvas = Image.new("RGB", (1080, 1440), "#101014")
    draw = ImageDraw.Draw(canvas)
    heading = ImageFont.truetype(str(fontfile), 64)
    bodyfont = ImageFont.truetype(str(fontfile), 38)
    small = ImageFont.truetype(str(fontfile), 27)
    draw.rounded_rectangle((80, 80, 160, 89), radius=4, fill="#c4b5fd")
    def wrap(text, font, width):
        lines, line = [], ""
        for char in text:
            if char == "\n":
                lines.append(line); line = ""; continue
            if draw.textlength(line + char, font=font) > width:
                lines.append(line); line = char
            else:
                line += char
        if line:
            lines.append(line)
        return lines
    y = 145
    for line in wrap(part["title"], heading, 920):
        draw.text((80, y), line, font=heading, fill="#fafafa"); y += 95
    y += 65
    text = re.sub(r"https?://\S+", "", part["body"]).strip()
    for line in wrap(text, bodyfont, 920)[:15]:
        draw.text((80, y), line, font=bodyfont, fill="#d1d1d8"); y += 60
    draw.text((80, 1340), "开发与创作 · 技术分享", font=small, fill="#9d91b8")
    canvas.save(target)
    return target

def compatible_gif(source, cache):
    from PIL import Image
    with Image.open(source) as picture:
        animated = getattr(picture, "n_frames", 1) > 1
        target = cache / (source.stem + ("-xhs.mp4" if animated else "-xhs.png"))
        if target.is_file() and target.stat().st_size:
            return str(target), "video/mp4" if animated else "image/png"
        if not animated:
            picture.convert("RGB").save(target)
            return str(target), "image/png"
    pending = target.with_name(target.stem + "-pending.mp4")
    try:
        subprocess.run(["ffmpeg", "-nostdin", "-v", "error", "-y", "-i", str(source),
                        "-vf", "pad=ceil(iw/2)*2:ceil(ih/2)*2", "-pix_fmt", "yuv420p",
                        "-movflags", "+faststart", "-crf", "18", str(pending)],
                       check=True, capture_output=True, timeout=90,
                       creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        os.replace(pending, target)
    finally:
        pending.unlink(missing_ok=True)
    return str(target), "video/mp4"

class _BrowserProgress:
    """Consume live and delayed copies once, preserving order within each platform."""
    def __init__(self, directory, notify):
        self.path = Path(directory) / "events.ndjson"
        self.notify = notify
        self.offset = 0
        self.latest = {}

    def accept(self, line):
        try:
            event = json.loads(line)
        except (ValueError, UnicodeError):
            return
        if not isinstance(event, dict):
            return
        channel = event.get("platform", "workspace")
        if not isinstance(channel, str) or channel not in PLATFORMS | {"workspace"}:
            return
        seq = event.pop("_progress", None)
        if seq is not None:
            if type(seq) is not int or seq <= self.latest.get(channel, 0):
                return
            self.latest[channel] = seq
        self.notify(event)

    def drain(self):
        try:
            with self.path.open("rb") as stream:
                stream.seek(self.offset)
                data = stream.read(MAX_JOB_BYTES)
        except OSError:
            return  # The file appears on the first event. stdout remains a fallback.
        # A concurrent append may end inside a UTF-8 code point.
        end = data.rfind(b"\n") + 1
        if end:
            self.offset += end
            for line in data[:end].splitlines():
                self.accept(line)


def run_browser(request, notify, root):
    with tempfile.TemporaryDirectory(prefix="request-", dir=root) as directory:
        request_file = Path(directory) / "request.json"
        atomic_json(request_file, request)
        script = PROJECT / "scripts/publish_browser.mjs"
        progress = _BrowserProgress(directory, notify)
        code = ("globalThis.xPicksPublishProgress=true; globalThis.xPicksPublishRequest="
                + json.dumps(str(request_file)) + "; await import(" + json.dumps(script.as_uri()) + ")")
        process = subprocess.Popen([str(ego_browser()), "nodejs", "-e", code], cwd=PROJECT,
                                   stdout=subprocess.PIPE, stderr=subprocess.STDOUT, encoding="utf-8",
                                   errors="replace", bufsize=1, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        lines = queue.Queue()
        def read():
            for line in process.stdout:
                lines.put(line)
            lines.put(None)
        reader = threading.Thread(target=read, daemon=True)
        reader.start()
        deadline, finished, result = time.monotonic() + (60 if request["action"] == "cleanup" else max(900, 300 * len(request.get("platforms", [])))), False, None
        try:
            while not finished:
                progress.drain()
                if time.monotonic() > deadline:
                    raise TimeoutError("平台处理超时，请核对已打开的草稿。")
                try:
                    line = lines.get(timeout=0.25)
                except queue.Empty:
                    continue
                if line is None:
                    progress.drain()
                    finished = True
                elif "PUBLISH_EVENT " in line:
                    progress.accept(line.split("PUBLISH_EVENT ", 1)[1])
                elif "PUBLISH_RESULT " in line:
                    result = json.loads(line.split("PUBLISH_RESULT ", 1)[1])
            process.wait(timeout=5)
            if isinstance(result, dict) and result.get("error"):
                raise RuntimeError(str(result["error"])[:300])
            require(process.returncode == 0 and isinstance(result, dict), "未能确认平台结果，请查看已有草稿。")
            return result
        finally:
            if process.poll() is None:
                process.terminate()
            process.stdout.close()

def cleanup_browser(request, root):
    result = run_browser(request, lambda event: None, root)
    return result.get("workspace")

class Publisher:
    def __init__(self, root, archives=None, runner=run_browser, loader=archive_entry, materialize=media_for_job, cleaner=None):
        self.root, self.archives = Path(root), Path(archives or PROJECT.parent / "Temp")
        self.root.mkdir(parents=True, exist_ok=True)
        self.cache = self.root / "media"
        self.cache.mkdir(exist_ok=True)
        self.history_cache = self.root / "history-media"
        self.history_cache.mkdir(exist_ok=True)
        self.runner, self.loader, self.materialize = runner, loader, materialize
        self.cleaner = cleaner or (cleanup_browser if runner is run_browser else None)
        self.lock, self.jobs, self.active = threading.RLock(), {}, None
        self.cleanup_guard = threading.Lock()
        for file in self.root.glob("job-*.json"):
            try:
                if file.stat().st_size > MAX_JOB_BYTES:
                    continue
                job = json.loads(file.read_text(encoding="utf-8"))
                if re.fullmatch(r"[a-f0-9]{32}", job.get("id", "")) is None:
                    continue
                identity(job["edition"], job["event"])
                recovered = False
                if any(part.get("state") == "published" for part in job.get("platforms", {}).values()):
                    # Enrich legacy jobs with available source context, but never
                    # manufacture a sent timestamp from their last write time.
                    if not isinstance(job.get("entry_snapshot"), dict):
                        try:
                            job["entry_snapshot"] = copy.deepcopy(self.loader(self.archives, job["edition"], job["event"]))
                            recovered = True
                        except (ValueError, OSError):
                            pass
                    if "publish_targets" not in job:
                        job["publish_targets"] = publish_targets(job)
                        recovered = True
                    try:
                        names, retained = retain_media(self.cache, self.history_cache, job, {})
                        if names != job.get("media_assets", {}) or retained != job.get("retained_media", {}):
                            job["media_assets"], job["retained_media"] = names, retained
                            recovered = True
                    except (ValueError, OSError):
                        pass
                if job.get("workspace", {}).get("state") == "running":
                    job["workspace"] = {"state": "cleanup_pending", "message": "正在恢复任务收尾。"}
                    recovered = True
                for platform, item in job["platforms"].items():
                    if item.get("url") and not result_url(platform, item["url"]):
                        item.pop("url", None)
                        recovered = True
                    if item["state"] in BUSY:
                        recovered = True
                        interrupted = item["state"] == "publishing"
                        item.update(state="uncertain" if interrupted else "error",
                                    message="服务重启，请先核对平台结果。" if interrupted else "准备中断，可以重试。",
                                    can_retry=not interrupted, updated_at=time.time())
                job["state"] = job_state(job)
                self.jobs[job["id"]] = job
                if recovered:
                    atomic_json(self.root / ("job-" + job["id"] + ".json"), job)
            except (OSError, ValueError, KeyError, TypeError):
                continue
        self._sync_workspace_receipts()
        self._kick_cleanup()

    def _sync_workspace_receipts(self, event=None):
        """Recover only exact, durable submission receipts, including late workers."""
        jobs = [job for job in self.jobs.values()
                if job["id"] != self.active and (event is None or job["event"] == event)
                and any(item.get("state") != "published" for item in job["platforms"].values())]
        if not jobs:
            return
        try:
            file = self.root / "workspace.json"
            if file.stat().st_size > MAX_WORKSPACE_BYTES:
                return
            record = json.loads(file.read_text(encoding="utf-8"))
            tasks = record.get("taskSpaces") if isinstance(record, dict) else None
            if not isinstance(tasks, dict):
                return
        except (OSError, ValueError):
            return
        for job in jobs:
            prefix = "/".join((job["edition"][:10], job["event"], job["edition"], job["id"]))
            key = hashlib.sha256(prefix.encode("utf-8")).hexdigest()
            task = tasks.get(key)
            if (not isinstance(task, dict) or task.get("owner") != "x-picks-task-space-v1"
                    or task.get("key") != key or not isinstance(task.get("name"), str)
                    or not task["name"].startswith("选题任务 " + key[:10] + "-")
                    or not isinstance(task.get("drafts"), dict)):
                continue
            changed = False
            for platform, item in job["platforms"].items():
                revision = item.get("revision")
                if (platform not in PLATFORMS or item.get("intent") != "publish"
                        or type(revision) is not int or revision < 0 or item.get("state") == "published"
                        or item.get("receipt_job_id", job["id"]) != job["id"]
                        or item.get("receipt_edition", job["edition"]) != job["edition"]):
                    continue
                draft = task["drafts"].get(prefix + "/" + platform + "/" + str(revision))
                if not isinstance(draft, dict) or draft.get("submission_started") is not True:
                    continue
                state = "published" if draft.get("published") is True else "uncertain"
                if item.get("state") == state:
                    continue
                item.update(state=state, can_retry=False, updated_at=time.time(),
                            message="已恢复平台发布成功回执。" if state == "published"
                            else "已恢复提交记录，请到平台核对结果，避免重复发布。")
                item.pop("blocked_by", None)
                url = result_url(platform, draft.get("url"))
                if url:
                    item["url"] = url
                if state == "published":
                    item["receipt_edition"], item["receipt_job_id"] = job["edition"], job["id"]
                    # A workspace write or submit-lock time is not a publication time.
                    observed = instant(draft.get("published_at"))
                    if observed is not None:
                        item["published_at"] = observed
                changed = True
            if changed:
                job["state"] = job_state(job)
                try:
                    self._save(job)
                except OSError:
                    # The browser receipt remains durable and can be read next time.
                    # Keep the recovered lock in memory even when this write fails.
                    pass

    def _cleanup_request(self, job):
        return {"action": "cleanup", "confirm_publish": False,
                "workspace_file": str(self.root / "workspace.json"),
                "draft_key": "/".join((job["edition"][:10], job["event"], job["edition"], job["id"]))}

    def _clean(self, job):
        if not self.cleaner:
            return {"state": "cleanup_pending", "message": "结果已保存，任务 Space 尚未关闭。"}
        try:
            status = workspace_status(self.cleaner(self._cleanup_request(job), self.root))
            if status and status["state"] != "running":
                return status
        except Exception:
            pass
        return {"state": "cleanup_pending", "message": "结果已保存，任务 Space 尚未关闭。"}

    def _kick_cleanup(self):
        if not self.cleaner or not self.cleanup_guard.acquire(blocking=False):
            return
        with self.lock:
            pending = [job["id"] for job in self.jobs.values()
                       if job.get("workspace", {}).get("state") == "cleanup_pending"]
            if self.active or not pending:
                self.cleanup_guard.release()
                return
        def recover():
            try:
                for ident in pending:
                    claimed = False
                    try:
                        with self.lock:
                            if self.active:
                                break
                            job = self.jobs[ident]
                            if job.get("workspace", {}).get("state") != "cleanup_pending":
                                continue
                            self.active, claimed = ident, True
                            job["workspace"] = {"state": "running", "message": "正在关闭任务 Space。"}
                            job["state"] = job_state(job)
                            self._save(job)
                            snapshot = copy.deepcopy(job)
                        status = self._clean(snapshot)
                        with self.lock:
                            job = self.jobs[ident]
                            job["workspace"] = status
                            job["state"] = job_state(job)
                            self._save(job)
                    except OSError:
                        with self.lock:
                            job = self.jobs[ident]
                            job["workspace"] = {"state": "cleanup_pending", "message": "收尾记录暂未保存，可稍后检查。"}
                            job["state"] = job_state(job)
                    finally:
                        with self.lock:
                            if claimed and self.active == ident:
                                self.active = None
            finally:
                self.cleanup_guard.release()
        threading.Thread(target=recover, name="x-picks-space-cleanup", daemon=True).start()

    def _save(self, job):
        job["updated_at"] = time.time()
        atomic_json(self.root / ("job-" + job["id"] + ".json"), job)

    def _find(self, edition, event, job_id=None):
        if job_id:
            require(isinstance(job_id, str) and re.fullmatch(r"[a-f0-9]{32}", job_id), "发布任务无效。")
            job = self.jobs.get(job_id)
            require(job and job["edition"] == edition and job["event"] == event, "没有找到这个选题的发布任务。")
            return job
        matches = [j for j in self.jobs.values() if j["edition"] == edition and j["event"] == event]
        return max(matches, key=lambda j:j["updated_at"]) if matches else None

    def _record(self, event):
        values = aggregate(self.jobs.values(), self.history_cache, event)
        return values[0] if values else None

    def _public(self, job):
        return public_job(job, self._record(job["event"]))

    def history(self):
        with self.lock:
            self._sync_workspace_receipts()
            return {"version": 1, "items": aggregate(self.jobs.values(), self.history_cache)}

    def history_media(self, name):
        path = verified_asset(self.history_cache, name)
        require(path is not None, "这条历史素材不可用。")
        return path

    def _entry(self, edition, event, job=None):
        try:
            return self.loader(self.archives, edition, event)
        except (ValueError, OSError):
            saved = (job or {}).get("entry_snapshot")
            if not isinstance(saved, dict) or saved.get("id") != event:
                raise
            return copy.deepcopy(saved)

    def _available(self, entry, edition, job=None):
        try:
            return available_platforms(entry, self.archives, edition)
        except (ValueError, OSError):
            # Animated GIF checks normally use the ZIP; historical snapshots
            # instead inspect the retained, digest-verified original.
            media = entry.get("media") or {}
            if media.get("type") == "gif" and job:
                source = verified_asset(self.history_cache, (job.get("media_assets") or {}).get(media.get("path")))
                if source:
                    from PIL import Image
                    with Image.open(source) as picture:
                        if getattr(picture, "n_frames", 1) > 1:
                            return list(PLATFORM_ORDER)
            return available_platforms(entry)

    def _inherit_locks(self, job):
        # A later edition is the same selection, not permission to send it again.
        record = self._record(job["event"])
        if not record:
            return
        for platform, saved in record["platforms"].items():
            previous = job["platforms"].get(platform, {})
            if saved["state"] not in FINAL_LOCK or previous.get("state") == "published":
                continue
            if previous.get("state") == "uncertain" and saved["state"] != "published":
                continue
            item = {key: copy.deepcopy(saved[key]) for key in
                    ("state", "message", "url", "published_at", "updated_at", "revision", "intent") if key in saved}
            item.update(can_retry=False, receipt_edition=saved["edition"], receipt_job_id=saved["job_id"])
            job["platforms"][platform] = item
            if saved.get("copy") is not None:
                job["copy"][platform] = copy.deepcopy(saved["copy"])

    def status(self, edition, event, job_id=None):
        identity(edition, event)
        with self.lock:
            self._sync_workspace_receipts(event)
            job = self._find(edition, event, job_id)
            entry = self._entry(edition, event, job)
            if job:
                self._inherit_locks(job)
            selected_copy = {**default_copy(entry, PLATFORM_ORDER), **(copy.deepcopy(job["copy"]) if job else {})}
            for platform, part in list(selected_copy.items()):
                state = (job or {}).get("platforms", {}).get(platform, {}).get("state")
                if state not in FINAL_LOCK and state not in {"queued", "preparing", "publishing"}:
                    selected_copy[platform] = clean_part(part, entry, platform)
            media = entry.get("media")
            return {"entry": {"id": event, "edition": edition, "media": {
                        "type": "video" if media and (media.get("preview_video") or media["type"] == "video") else ("image" if media else "text"),
                        "filename": media.get("filename", "") if media else ""}},
                    "copy": selected_copy, "job": self._public(job) if job else None,
                    "record": self._record(event),
                    "available_platforms": self._available(entry, edition, job),
                    "platform_limits": copy.deepcopy(PLATFORM_LIMITS), "tag_policy": 1}

    def submit(self, payload):
        require(isinstance(payload, dict) and not set(payload) - {"action", "edition", "event", "platforms", "copy", "job_id", "source_nonce"}, "发布请求格式无效。")
        action, edition, event = (payload.get(k) for k in ("action", "edition", "event"))
        require(action in {"prepare", "publish", "retry", "open", "cancel"}, "未知的发布操作。")
        identity(edition, event)
        platforms = payload.get("platforms", [])
        require(isinstance(platforms, list) and 1 <= len(platforms) <= len(PLATFORMS) and all(isinstance(p, str) and p in PLATFORMS for p in platforms) and len(set(platforms)) == len(platforms), "请选择发布平台。")
        nonce = payload.get("source_nonce", "")
        require(isinstance(nonce, str) and re.fullmatch(r"[a-f0-9]{32}", nonce), "请从当前选题页重新操作。")
        with self.lock:
            self._sync_workspace_receipts(event)
            job = self._find(edition, event, payload.get("job_id"))
            entry = self._entry(edition, event, job)
            if job:
                self._inherit_locks(job)
            if action in {"retry", "open", "cancel"}:
                require(job, "请先准备这个选题。")
            if action == "cancel":
                atomic_json(self.root / ("cancel-" + job["id"] + ".json"), {"cancel": True})
                for p, item in job["platforms"].items():
                    if item["state"] == "queued":
                        item.update(state="cancelled", message="已取消。", can_retry=True, updated_at=time.time())
                job["state"] = job_state(job)
                self._save(job)
                return self._public(job)
            if self.active:
                if job and self.active == job["id"]:
                    return self._public(job)
                raise ValueError("另一个选题正在处理，完成后即可发布这一条。")
            if action in {"prepare", "publish", "retry"}:
                available = self._available(entry, edition, job)
                for platform in platforms:
                    prior = (job or {}).get("platforms", {}).get(platform, {})
                    if prior.get("state") not in FINAL_LOCK:
                        require(platform in available, PLATFORM_NAMES[platform] + "需要视频素材，请选择带视频的选题。")
            provided = payload.get("copy") if "copy" in payload else None
            if "copy" not in payload:
                provided = copy.deepcopy(job["copy"]) if job else {}
                missing = [p for p in platforms if p not in provided]
                provided.update(default_copy(entry, missing))
            content = validate_copy(provided, platforms, entry)
            if job is None:
                require(action in {"prepare", "publish"}, "发布任务不存在。")
                job = {"id": uuid.uuid4().hex, "event": event, "edition": edition, "intent": action,
                       "state": "queued", "platforms": {}, "copy": {}, "source_nonce": nonce, "updated_at": time.time(),
                       "created_at": time.time(), "publish_targets": [], "entry_snapshot": copy.deepcopy(entry)}
                self._inherit_locks(job)
                self.jobs[job["id"]] = job
            if not isinstance(job.get("entry_snapshot"), dict):
                job["entry_snapshot"] = copy.deepcopy(entry)
            plan = set(publish_targets(job))
            if action == "publish":
                plan.update(platforms)
            job["publish_targets"] = [p for p in PLATFORM_ORDER if p in plan]
            targets = []
            resume_legacy_cover = False
            for platform in platforms:
                previous = job["platforms"].get(platform)
                if action != "open" and previous and previous["state"] in FINAL_LOCK:
                    continue
                if action == "retry" and (not previous or previous["state"] not in RETRYABLE):
                    continue
                if action == "open":
                    require(previous is not None, "此平台还没有准备过草稿。")
                    targets.append(platform)
                    continue
                changed = job["copy"].get(platform) != content[platform]
                revision = (previous or {}).get("revision", 0) + int(changed)
                if platform == "kuaishou":
                    # Only a separate, explicit retry of the same approved row may
                    # replace the old native cover. Never carry this grant in copy.
                    prompted = job.pop("_kuaishou_legacy_cover_revision", None)
                    resume_legacy_cover = (action == "retry" and platforms == ["kuaishou"] and not changed
                                           and previous["state"] == "user_editing" and previous.get("intent") == "publish"
                                           and type(prompted) is int and type(previous.get("revision")) is int
                                           and prompted == revision)
                if action == "prepare" and previous and previous["state"] == "ready" and not changed:
                    continue
                job["copy"][platform] = content[platform]
                intent = previous.get("intent", "prepare") if action == "retry" and previous else action
                job["platforms"][platform] = {"state": "queued", "message": "正在准备…", "can_retry": False,
                                              "revision": revision, "intent": intent, "updated_at": time.time()}
                targets.append(platform)
            if not targets:
                job["state"] = job_state(job)
                self._save(job)
                return self._public(job)
            if action != "open":
                job["intent"] = "publish" if any(job["platforms"][p].get("intent") == "publish" for p in targets) else "prepare"
            job["source_nonce"], job["requested"] = nonce, targets
            job["state"] = "queued"
            self._save(job)
            (self.root / ("cancel-" + job["id"] + ".json")).unlink(missing_ok=True)
            self.active = job["id"]
            snapshot = copy.deepcopy(job)
            thread = threading.Thread(target=self._execute, args=(snapshot, action, resume_legacy_cover), daemon=True)
            thread.start()
            return self._public(job)

    def _execute(self, snapshot, action, resume_legacy_cover=False):
        ident = snapshot["id"]
        def progress(event):
            workspace = workspace_status(event.get("workspace"))
            if workspace:
                with self.lock:
                    job = self.jobs[ident]
                    job["workspace"] = workspace
                    job["state"] = job_state(job)
                    self._save(job)
                return
            platform, state = event.get("platform"), event.get("state")
            if platform not in snapshot["requested"] or state not in STATES:
                return
            with self.lock:
                job = self.jobs[ident]
                previous = job["platforms"][platform]
                already_published = previous["state"] == "published"
                if previous["state"] in FINAL_LOCK and state != previous["state"]:
                    return
                if state == "published" and previous["state"] != "published":
                    if action == "open" or previous.get("intent") != "publish":
                        return
                    previous["published_at"] = time.time()
                    previous["receipt_edition"], previous["receipt_job_id"] = job["edition"], job["id"]
                previous.update(state=state, message=str(event.get("message", ""))[:300], can_retry=state in RETRYABLE,
                                updated_at=time.time())
                if platform == "kuaishou":
                    if (state == "user_editing" and event.get("recovery") == "kuaishou_legacy_cover"
                            and previous.get("intent") == "publish" and type(previous.get("revision")) is int):
                        job["_kuaishou_legacy_cover_revision"] = previous["revision"]
                    else:
                        job.pop("_kuaishou_legacy_cover_revision", None)
                blocked_by = event.get("blocked_by")
                if state == "blocked" and isinstance(blocked_by, str) and blocked_by in {*PLATFORMS, "workspace"}:
                    previous["blocked_by"] = blocked_by
                else:
                    previous.pop("blocked_by", None)
                url = event.get("url")
                if result_url(platform, url) and (not already_published or not previous.get("url")):
                    previous["url"] = url
                job["state"] = job_state(job)
                self._save(job)
        try:
            with self.lock:
                self.jobs[ident]["workspace"] = {"state": "running"}
                self.jobs[ident]["state"] = "running"
                self._save(self.jobs[ident])
            # An unopened, unsubmitted draft can be restored from verified cached media.
            # Opening a submitted result needs no media and must never prepare or submit again.
            needs_media = action != "open" or any(snapshot["platforms"][p]["state"] not in FINAL_LOCK for p in snapshot["requested"])
            media = self.materialize(self.archives, self.cache, snapshot) if needs_media else {
                p: {"text": snapshot["copy"][p]["body"], **({"title": snapshot["copy"][p]["title"], "tags": snapshot["copy"][p]["tags"]} if p != "x" else {})} for p in snapshot["requested"]}
            if needs_media:
                names, retained = retain_media(self.cache, self.history_cache, snapshot, media,
                                               strict=self.materialize is media_for_job)
                with self.lock:
                    job = self.jobs[ident]
                    job["media_assets"], job["retained_media"] = names, retained
                    self._save(job)
            request = {"action": "open" if action == "open" else snapshot["intent"],
                       "source_nonce": snapshot["source_nonce"],
                       "source_key": "publish:" + snapshot["edition"] + "/" + snapshot["event"], "workspace_file": str(self.root / "workspace.json"),
                       "cancel_file": str(self.root / ("cancel-" + ident + ".json")),
                       "draft_key": "/".join((snapshot["edition"][:10], snapshot["event"], snapshot["edition"], ident)),
                       "platforms": snapshot["requested"], "copy": media,
                       "actions": {p: ("open" if action == "open" else snapshot["platforms"][p].get("intent", "prepare")) for p in snapshot["requested"]},
                       "revisions": {p:snapshot["platforms"][p].get("revision", 0) for p in snapshot["requested"]},
                       "activate": action == "open", "confirm_publish": action != "open" and snapshot["intent"] == "publish"}
            if resume_legacy_cover:
                request["copy"]["kuaishou"] = {**request["copy"]["kuaishou"], "resume_legacy_cover": True}
            result = self.runner(request, progress, self.root)
            for p, item in result.get("platforms", {}).items():
                progress({"platform": p, **item})
            if result.get("workspace"):
                progress({"workspace": result["workspace"]})
        except Exception as error:
            with self.lock:
                for p in snapshot["requested"]:
                    item = self.jobs[ident]["platforms"][p]
                    if action == "open":
                        item["message"] = str(error)[:300]
                        continue
                    if item["state"] in FINAL_LOCK | {"cancelled"}:
                        continue
                    uncertain = item["state"] == "publishing"
                    item.update(state="uncertain" if uncertain else "error",
                                message="发布结果待核对，请打开平台查看。" if uncertain else str(error)[:300],
                                can_retry=not uncertain, updated_at=time.time())
            if self.cleaner:
                progress({"workspace": self._clean(snapshot)})
        finally:
            with self.lock:
                job = self.jobs[ident]
                if job.get("workspace", {}).get("state") == "running":
                    job["workspace"] = {"state": "cleanup_pending", "message": "结果已保存，正在检查任务 Space。"}
                if action != "open":
                    for p in snapshot["requested"]:
                        item = job["platforms"][p]
                        if item["state"] in BUSY:
                            uncertain = item["state"] == "publishing"
                            item.update(state="uncertain" if uncertain else "error", message="没有收到完整的平台结果，请核对后重试。", can_retry=not uncertain, updated_at=time.time())
                job["state"] = job_state(job)
                try:
                    self._save(job)
                finally:
                    if self.active == ident:
                        self.active = None
            self._kick_cleanup()
