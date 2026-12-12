"""Durable, append-only local selection checkpoints.

A checkpoint has a stable job-derived identifier and edition. Media is copied
and hash-checked before the manifest is atomically replaced. Research files
are not served directly and a failed draft cannot replace an accepted item.
"""
import hashlib
import json
import os
import re
import shutil
import tempfile
from datetime import datetime
from pathlib import Path

from batch import BEIJING, DAILY_TARGET, MAX_MANIFEST_BYTES, MAX_SITE_BYTES, require, timestamp, validate_manifest, digest
from merge_selection import save
from research_worker import lease

JOB = re.compile(r"[a-f0-9]{32}")
KEY = re.compile(r"[a-f0-9]{64}")
ASSET = re.compile(r"[a-f0-9]{64}\.(?:mp4|png|jpe?g|gif)")


def partial_id(job_id):
    require(isinstance(job_id, str) and JOB.fullmatch(job_id), "无效的研究任务标识")
    return hashlib.sha256(("x-picks-partial/v1/" + job_id).encode()).hexdigest()


class PartialSelections:
    def __init__(self, history_root):
        self.root = Path(history_root).resolve() / "partials"

    def folder(self, key):
        require(isinstance(key, str) and KEY.fullmatch(key), "无效的增量批次标识")
        path = self.root / key
        require(path.resolve().parent == self.root, "增量批次路径不匹配")
        return path

    def record(self, key):
        f = self.folder(key) / "checkpoint.json"
        if not f.is_file():
            return None
        require(f.stat().st_size <= MAX_MANIFEST_BYTES * 2, "增量清单大小异常")
        value = json.loads(f.read_text(encoding="utf-8"))
        require(value["id"] == key == partial_id(value["job_id"]), "增量批次归属不一致")
        batch = value["batch"]
        require(batch["version"] == 7 and 0 < len(batch["items"]) <= DAILY_TARGET, "增量清单无效")
        validate_manifest(batch)
        return value

    def records(self, now=None):
        from selection_history import retained
        for folder in self.root.glob("*"):
            if not folder.is_dir() or not KEY.fullmatch(folder.name):
                continue
            try:
                record = self.record(folder.name)
                if record and retained(record["batch"]["date"], now):
                    yield record
            except (OSError, ValueError, KeyError, TypeError, AttributeError):
                continue

    def asset(self, record, name):
        require(isinstance(name, str) and ASSET.fullmatch(name), "增量素材名称无效")
        member = "media/" + name
        expected = validate_manifest(record["batch"]).get(member)
        require(expected is not None, "增量素材不在已核验清单中")
        from selection_history import checked_file
        folder = self.folder(record["id"]) / "media"
        path = folder / name
        require(path.resolve().parent == folder.resolve() and checked_file(path, expected), "增量素材缺失或指纹变化")
        return path

    def find_edition(self, edition):
        for record in self.records():
            if record["batch"]["updated_at"] == edition:
                return record
        return None

    def entry(self, edition, event):
        record = self.find_edition(edition)
        if record is None:
            return None
        batch = record["batch"]
        entry = next((item for item in batch["items"] if item["id"] == event), None)
        if not entry:
            return None
        media = validate_manifest(batch)
        # The existing publisher accepts a sealed content-addressed directory.
        for name in validate_manifest({**batch, "items": [entry]}):
            self.asset(record, Path(name).name)
        return self.folder(record["id"]), entry, media

    def append(self, job_id, source, single, paths, *, previous, removed, base):
        """Validate one independently built item and commit its immutable snapshot."""
        from regenerate import identities
        from selection_history import checked_file
        key = partial_id(job_id)
        folder = self.folder(key)
        folder.mkdir(parents=True, exist_ok=True)
        require(single["version"] == 7 and len(single["items"]) == 1, "增量交付须逐条验证")
        media = validate_manifest(single)
        require(set(media) == set(paths), "增量素材清单不一致")
        stamp = timestamp(single["updated_at"])
        now = datetime.now(BEIJING)
        from selection_history import retained
        require(timestamp(base) < stamp <= now and retained(single["date"], now), "增量选题日期无效")
        item = single["items"][0]
        with lease(folder / "write.lock") as acquired:
            require(acquired, "增量成果正在保存，请重试")
            record = self.record(key)
            existing = record["batch"] if record else {**single, "items": []}
            if any(old["id"] == item["id"] for old in existing["items"]):
                return False
            keys = identities(item)
            seen = set(previous) | {("event", value) for value in removed}
            for old in existing["items"]:
                seen.update(identities(old))
            require(not keys.intersection(seen), "增量选题重复或已被移除")
            require(len(existing["items"]) < DAILY_TARGET, "本轮已达到目标数量")
            # A next-day retry preserves the first edition and its accepted entries.
            combined = {**existing, "items": [*existing["items"], item]}
            all_media = validate_manifest(combined)
            directory = folder / "media"
            directory.mkdir(exist_ok=True)
            total = 0
            for member, fingerprint in all_media.items():
                target = directory / Path(member).name
                if checked_file(target, fingerprint):
                    total += target.stat().st_size
                else:
                    require(member in paths, "已有增量素材缺失，未覆盖旧成果")
                    asset = Path(paths[member])
                    size = asset.stat().st_size
                    require(size > 0 and total + size <= MAX_SITE_BYTES - MAX_MANIFEST_BYTES, "本期素材超过容量")
                    total += size
            require(total <= MAX_SITE_BYTES - MAX_MANIFEST_BYTES, "本期素材超过容量")
            for member, fingerprint in media.items():
                target = directory / Path(member).name
                if checked_file(target, fingerprint):
                    continue
                with tempfile.NamedTemporaryFile(dir=directory, suffix=".pending", delete=False) as temp:
                    pending = Path(temp.name)
                try:
                    shutil.copyfile(paths[member], pending)
                    require(checked_file(pending, fingerprint), "研究素材在校验后发生变化")
                    os.replace(pending, target)
                finally:
                    pending.unlink(missing_ok=True)
            value = {"id": key, "job_id": job_id, "source": source, "target": DAILY_TARGET,
                     "updated_at": now.isoformat(), "batch": combined}
            save(folder / "checkpoint.json", value)
        return True
