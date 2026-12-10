"""Read-only event history projected from the durable publisher job ledger.

Jobs retain immutable entry snapshots and first-confirmed platform receipts.  A
preparation is never a publication plan, and old timestamps stay unknown.
"""
import copy
import math
import re
import shutil
import tempfile
import os
from functools import lru_cache
from pathlib import Path

from batch import digest
from platform_copy import PLATFORM_ORDER

ASSET = re.compile(r"[a-f0-9]{64}\.(?:mp4|png|jpe?g|gif)")
MEDIA_FIELDS = ("path", "poster", "preview_video")
FILE_FIELDS = ("media_file", "cover_file", "cover_file_vertical", "cover_file_horizontal")


def instant(value):
    return value if type(value) in (int, float) and math.isfinite(value) and value > 0 else None


def publish_targets(job):
    explicit = job.get("publish_targets")
    targets = set(explicit) if isinstance(explicit, list) and all(isinstance(p, str) for p in explicit) else {
        p for p, item in job.get("platforms", {}).items() if item.get("intent") == "publish"
    }
    targets.update(p for p, item in job.get("platforms", {}).items() if item.get("state") in {"published", "uncertain"})
    return [p for p in PLATFORM_ORDER if p in targets]


@lru_cache(maxsize=512)
def _checked_digest(path, size, modified, changed):
    return digest(Path(path))


def verified_asset(directory, name):
    """Only expose content-addressed, unchanged files inside the history cache."""
    if not isinstance(name, str) or not ASSET.fullmatch(name):
        return None
    try:
        directory = Path(directory).resolve()
        path = (directory / name).resolve()
        if path.parent != directory or not path.is_file():
            return None
        stat = path.stat()
        if stat.st_size <= 0 or _checked_digest(str(path), stat.st_size, stat.st_mtime_ns, stat.st_ctime_ns) != path.stem:
            return None
        return path
    except OSError:
        return None


def retain_asset(directory, source, expected=None):
    source, directory = Path(source), Path(directory)
    fingerprint = digest(source)
    if expected is not None and fingerprint != expected:
        raise ValueError("发布素材指纹已变化，请重新准备。")
    if source.suffix.lower() not in {".mp4", ".png", ".jpg", ".jpeg", ".gif"}:
        raise ValueError("发布素材格式无效。")
    name = fingerprint + source.suffix.lower()
    if verified_asset(directory, name):
        return name
    directory.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=directory, delete=False) as staged:
        pending = Path(staged.name)
    try:
        with source.open("rb") as incoming, pending.open("wb") as outgoing:
            shutil.copyfileobj(incoming, outgoing, 1024 * 1024)
            outgoing.flush()
            os.fsync(outgoing.fileno())
        if digest(pending) != fingerprint:
            raise ValueError("发布素材保存失败，请重新准备。")
        os.replace(pending, directory / name)
    finally:
        pending.unlink(missing_ok=True)
    return name


def retain_media(cache, history, job, materialized, *, strict=False):
    """Retain verified original/derived media before a browser can submit a post."""
    cache, history = Path(cache).resolve(), Path(history)
    entry = job.get("entry_snapshot") or {}
    asset = entry.get("media") or {}
    names = copy.deepcopy(job.get("media_assets") or {})
    retained = copy.deepcopy(job.get("retained_media") or {})

    def keep(path, expected=None):
        if not path:
            return None
        source = Path(path).resolve()
        if source.parent != cache or not source.is_file():
            if strict:
                raise ValueError("发布素材尚未安全保存，请重新准备。")
            return None
        return retain_asset(history, source, expected)

    for field in MEDIA_FIELDS:
        original = asset.get(field)
        if not isinstance(original, str):
            continue
        basename = Path(original).name
        if not ASSET.fullmatch(basename):
            if strict:
                raise ValueError("选题素材指纹无效。")
            continue
        saved = keep(cache / basename, Path(basename).stem)
        if saved:
            names[original] = saved

    for platform, part in materialized.items():
        saved = {}
        for field in FILE_FIELDS:
            if part.get(field):
                name = keep(part[field])
                if name:
                    saved[field] = name
        if saved:
            saved["mime"] = part.get("mime")
            retained[platform] = saved
    return names, retained


def media_urls(job, directory):
    asset = (job.get("entry_snapshot") or {}).get("media") or {}
    names = job.get("media_assets") or {}
    return {
        field: "/api/publish/media/" + names[original]
        if verified_asset(directory, names.get(original)) else None
        for field in MEDIA_FIELDS
        if isinstance((original := asset.get(field)), str)
    }


def aggregate(jobs, history_directory, event=None):
    groups = {}
    for job in jobs:
        if event is not None and job.get("event") != event:
            continue
        groups.setdefault(job["event"], []).append(job)
    records = []
    for ident, group in groups.items():
        # updated_at is ordering metadata only, never a substitute for sent time.
        group.sort(key=lambda j: (j.get("edition", ""), instant(j.get("created_at")) or instant(j.get("updated_at")) or 0, j["id"]))
        targets = set()
        platforms, copies, observed = {}, {}, {}
        for job in group:
            targets.update(publish_targets(job))
            for platform, item in job.get("platforms", {}).items():
                if platform not in PLATFORM_ORDER:
                    continue
                previous = platforms.get(platform)
                # A confirmed receipt wins over any later preparation, error or stale job.
                if previous and previous["state"] == "published":
                    continue
                # An unknown submit result remains locked until real evidence resolves it.
                if previous and previous["state"] == "uncertain" and item["state"] != "published":
                    continue
                changed = instant(item.get("updated_at")) or instant(job.get("updated_at")) or instant(job.get("created_at")) or 0
                if previous and item["state"] not in {"published", "uncertain"} and observed[platform] > changed:
                    continue
                observed[platform] = changed
                part = {key: copy.deepcopy(item[key]) for key in
                        ("state", "message", "url", "can_retry", "revision", "intent") if key in item}
                part.update(published_at=instant(item.get("published_at")),
                            updated_at=instant(item.get("updated_at")),
                            edition=item.get("receipt_edition", job["edition"]),
                            job_id=item.get("receipt_job_id", job["id"]),
                            copy=copy.deepcopy(job.get("copy", {}).get(platform)))
                platforms[platform] = part
                if part["copy"] is not None:
                    copies[platform] = copy.deepcopy(part["copy"])
        if not targets:
            continue
        confirmed = [p for p in PLATFORM_ORDER if platforms.get(p, {}).get("state") == "published"]
        successful_jobs = [j for j in group if any(
            p.get("state") == "published" and p.get("receipt_job_id", j["id"]) == j["id"]
            for p in j.get("platforms", {}).values())]
        def first_receipt(job):
            values = [instant(p.get("published_at")) for p in job.get("platforms", {}).values()
                      if p.get("state") == "published" and p.get("receipt_job_id", job["id"]) == job["id"]]
            return min(values) if values and all(v is not None for v in values) else 0
        successful_jobs.sort(key=lambda j: (first_receipt(j), j["edition"], j["id"]))
        original = (successful_jobs or group)[0]
        newest = max(group, key=lambda j: (instant(j.get("updated_at")) or 0, j["id"]))
        times = [platforms[p]["published_at"] for p in confirmed if platforms[p]["published_at"] is not None]
        complete = bool(targets) and targets <= set(confirmed)
        pending = targets - set(confirmed)
        resumable = [j for j in group if pending.intersection(publish_targets(j))]
        resume = max(resumable, key=lambda j: (instant(j.get("updated_at")) or 0, j["id"])) if resumable else original
        records.append({
            "id": ident, "event": ident, "edition": original["edition"],
            "editions": list(dict.fromkeys(j["edition"] for j in group)),
            "resume_job_id": resume["id"], "resume_edition": resume["edition"],
            "job_id": original["id"], "latest_job_id": newest["id"], "entry": copy.deepcopy(original.get("entry_snapshot")),
            "context_available": isinstance(original.get("entry_snapshot"), dict),
            "media_urls": media_urls(original, history_directory),
            "media_available": isinstance(original.get("entry_snapshot"), dict) and
                              (not original["entry_snapshot"].get("media") or
                               bool(media_urls(original, history_directory)) and all(media_urls(original, history_directory).values())),
            "copy": copies, "platforms": platforms,
            "publish_targets": [p for p in PLATFORM_ORDER if p in targets],
            "has_success": bool(confirmed), "completed": complete,
            "published_at": min(times) if times and len(times) == len(confirmed) else None,
            "last_published_at": max(times) if times else None,
            "updated_at": instant(newest.get("updated_at")),
        })
    records.sort(key=lambda r: (r["last_published_at"] or 0, r["updated_at"] or 0, r["id"]), reverse=True)
    return records
