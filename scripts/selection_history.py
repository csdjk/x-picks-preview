"""Retain five Beijing calendar days of complete selection batches and attempts.

This store is separate from publication receipts.  Pruning only touches this
module's manifest rows, content-addressed archive copies and derived media cache.
"""
import argparse
import copy
import json
import os
import re
import shutil
import sqlite3
import tempfile
from contextlib import closing
from datetime import datetime, timedelta
from functools import lru_cache
from pathlib import Path
from zipfile import ZipFile

from batch import BEIJING, digest, require, timestamp, validate_archive, validate_manifest

# The archive limit covers media and its manifest only. Reserve a bounded
# amount for the site shell and compact history index without raising that
# limit or dropping content from a verified edition.
MAX_PUBLIC_SITE_BYTES = 950_000_000
RETENTION_DAYS = 5
HISTORY_LABEL = "x-picks-history-v1"
MEDIA_TAG = "x-picks-history-media-v1"
MEDIA_BASE = f"https://github.com/csdjk/x-picks-preview/releases/download/{MEDIA_TAG}/"
ASSET = re.compile(r"[a-f0-9]{64}\.(?:mp4|png|jpe?g|gif)")
BATCH_ID = re.compile(r"[a-f0-9]{64}")
JOB_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9_-]{0,100}")
SOURCES = {"manual", "scheduled", "imported"}
STATES = {"queued", "running", "failed", "cancelled", "completed"}


def default_directory():
    return Path(__file__).resolve().parents[2] / "Temp" / "x-picks-selection-history"


def instant(now=None):
    value = now or datetime.now(BEIJING)
    if isinstance(value, str):
        value = timestamp(value)
    require(isinstance(value, datetime) and value.tzinfo is not None, "历史时间须包含时区")
    return value.astimezone(BEIJING)


def retained(day, now=None):
    today = instant(now).date()
    try:
        from datetime import date
        value = date.fromisoformat(day)
    except (ValueError, TypeError):
        return False
    return today - timedelta(days=RETENTION_DAYS - 1) <= value <= today


def empty_index(now=None, current_edition=""):
    return {"version": 1, "retention_days": RETENTION_DAYS, "timezone": "Asia/Shanghai",
            "generated_at": instant(now).isoformat(), "current_edition": current_edition, "entries": []}


def ready_entry(batch, sha, source="imported", *, media_base="", manifest_url=""):
    require(BATCH_ID.fullmatch(sha) is not None, "历史批次指纹无效")
    return {"id": sha, "edition": batch["updated_at"], "date": batch["date"],
            "updated_at": batch["updated_at"], "count": len(batch["items"]), "status": "ready",
            "manifest_url": manifest_url or f"data/history/{sha}.json", "media_base": media_base,
            "source": source if source in SOURCES else "imported", "message": ""}


def project(batch, removed):
    blocked = set(removed)
    return {**copy.deepcopy(batch), "items": [copy.deepcopy(item) for item in batch["items"]
                                             if item["id"] not in blocked]}


@lru_cache(maxsize=1024)
def _fingerprint(path, size, modified, changed):
    return digest(Path(path))


def checked_file(path, expected):
    try:
        data = path.stat()
        return path.is_file() and _fingerprint(str(path), data.st_size, data.st_mtime_ns,
                                               data.st_ctime_ns) == expected
    except OSError:
        return False


class SelectionHistory:
    def __init__(self, directory=None):
        self.directory = Path(directory or default_directory()).resolve()
        self.directory.mkdir(parents=True, exist_ok=True)
        self.archives = self.directory / "archives"
        self.cache = self.directory / "media"
        self.archives.mkdir(exist_ok=True)
        self.cache.mkdir(exist_ok=True)
        with closing(self.db()) as db, db:
            db.execute("""CREATE TABLE IF NOT EXISTS entries(
                id TEXT PRIMARY KEY, data TEXT NOT NULL, manifest TEXT,
                archive_path TEXT NOT NULL DEFAULT '', job_id TEXT NOT NULL DEFAULT '')""")

    def db(self):
        return sqlite3.connect(self.directory / "history.sqlite3", timeout=60)

    def _rows(self, db, now=None):
        rows = []
        for row in db.execute("SELECT id,data,manifest,archive_path,job_id FROM entries"):
            data = json.loads(row[1])
            if retained(data.get("date"), now):
                rows.append((row[0], data, row[2], row[3], row[4]))
        return rows

    def _prune(self, db, now=None):
        keep = self._rows(db, now)
        ids = {row[0] for row in keep}
        for key, in db.execute("SELECT id FROM entries").fetchall():
            if key not in ids:
                db.execute("DELETE FROM entries WHERE id=?", (key,))
        referenced = set()
        for _, _, raw, _, _ in keep:
            if raw:
                referenced.update(Path(name).name for name in validate_manifest(json.loads(raw)))
        for path in self.archives.glob("*.zip"):
            if BATCH_ID.fullmatch(path.stem) and path.stem not in ids and not path.is_symlink():
                try:
                    path.unlink()
                except OSError:  # An in-flight upload/download may still hold the original.
                    pass
        for path in self.cache.iterdir():
            if ASSET.fullmatch(path.name) and path.name not in referenced and not path.is_symlink():
                try:
                    path.unlink()
                except OSError:
                    pass

    def record_archive(self, archive, source="manual", job_id="", now=None):
        archive = Path(archive).resolve()
        batch = validate_archive(archive)
        sha = digest(archive)
        require(not job_id or JOB_ID.fullmatch(job_id), "历史任务标识无效")
        record = ready_entry(batch, sha, source)
        raw = json.dumps(batch, ensure_ascii=False, separators=(",", ":"))
        with closing(self.db()) as db, db:
            db.execute("BEGIN IMMEDIATE")
            existing = db.execute("SELECT manifest,data,job_id FROM entries WHERE id=?", (sha,)).fetchone()
            if existing:
                require(existing[0] == raw, "历史批次原件发生变化")
                previous = json.loads(existing[1])
                if source == "imported" and previous["source"] != "imported":
                    record["source"] = previous["source"]
                job_id = job_id or existing[2]
            target = self.archives / (sha + ".zip")
            if retained(batch["date"], now) and not checked_file(target, sha):
                with tempfile.NamedTemporaryFile(dir=self.archives, suffix=".pending", delete=False) as handle:
                    pending = Path(handle.name)
                try:
                    pending.unlink()
                    try:
                        os.link(archive, pending)
                    except OSError:
                        shutil.copyfile(archive, pending)
                    require(checked_file(pending, sha), "历史包复制后指纹不匹配")
                    os.replace(pending, target)
                finally:
                    pending.unlink(missing_ok=True)
            db.execute("INSERT OR REPLACE INTO entries VALUES(?,?,?,?,?)",
                       (sha, json.dumps(record, ensure_ascii=False), raw, str(target), job_id))
            if job_id:
                db.execute("DELETE FROM entries WHERE id=?", ("attempt-" + job_id,))
            self._prune(db, now)
        return record

    def record_attempt(self, job_id, state, phase="", message="", started_at=None, edition="",
                       source="manual", now=None):
        require(isinstance(job_id, str) and JOB_ID.fullmatch(job_id), "历史任务标识无效")
        require(state in STATES, "历史任务状态无效")
        moment = instant(now)
        started = instant(started_at) if started_at else moment
        key = "attempt-" + job_id
        with closing(self.db()) as db, db:
            db.execute("BEGIN IMMEDIATE")
            existing = db.execute("SELECT data FROM entries WHERE id=?", (key,)).fetchone()
            if existing and started_at is None:
                started = timestamp(json.loads(existing[0])["edition"])
            linked = db.execute("SELECT id FROM entries WHERE job_id=? AND manifest IS NOT NULL", (job_id,)).fetchone()
            if linked:
                db.execute("DELETE FROM entries WHERE id=?", (key,))
                return
            record = {"id": key, "edition": started.isoformat(), "date": started.date().isoformat(),
                      "updated_at": moment.isoformat(), "count": 0, "status": state,
                      "manifest_url": "", "media_base": "", "source": source if source in SOURCES else "manual",
                      "message": str(message)[:400], "phase": str(phase)[:80]}
            if edition:
                record["result_edition"] = edition
            db.execute("INSERT OR REPLACE INTO entries VALUES(?,?,?,?,?)",
                       (key, json.dumps(record, ensure_ascii=False), None, "", job_id))
            self._prune(db, moment)

    def index(self, now=None, current_edition="", base_url="", removed=()):
        result = empty_index(now, current_edition)
        with closing(self.db()) as db:
            rows = self._rows(db, now)
        ready_editions = {row[1]["edition"] for row in rows if row[2]}
        for key, data, raw, _, _ in rows:
            entry = copy.deepcopy(data)
            if raw:
                entry["count"] = len(project(json.loads(raw), removed)["items"])
                entry["manifest_url"] = f"{base_url}/api/selection/batch?id={key}"
                entry["media_base"] = f"{base_url}/api/selection/media/"
            elif data["status"] == "completed" and data.get("result_edition") in ready_editions:
                continue
            result["entries"].append(entry)
        # Local-only incremental batches are separately addressable, never public releases.
        from partial_selections import PartialSelections
        partials = PartialSelections(self.directory)
        completed_jobs = {row[4] for row in rows if row[2] and row[4]}
        complete_editions = {row[1]["edition"] for row in rows if row[2]}
        for record in partials.records(now):
            if record["job_id"] in completed_jobs:
                continue
            batch = project(record["batch"], removed)
            if batch["updated_at"] in complete_editions or not batch["items"]:
                continue
            attempt = next((row[1] for row in rows if row[4] == record["job_id"] and not row[2]), {})
            entry = ready_entry(batch, record["id"], record["source"],
                                media_base=f"{base_url}/api/selection/media/",
                                manifest_url=f"{base_url}/api/selection/batch?id={record['id']}")
            entry.update(status="partial", target=record["target"], updated_at=record["updated_at"],
                         message=attempt.get("message", ""), phase=attempt.get("phase", ""),
                         job_state=attempt.get("status", "running"))
            result["entries"] = [row for row in result["entries"] if row["id"] != "attempt-" + record["job_id"]]
            result["entries"].append(entry)
        result["entries"].sort(key=lambda item: (timestamp(item["updated_at"]), item["id"]), reverse=True)
        return result

    def _batch_row(self, key, now=None):
        require(isinstance(key, str) and BATCH_ID.fullmatch(key), "历史批次标识无效")
        with closing(self.db()) as db:
            row = db.execute("SELECT data,manifest,archive_path FROM entries WHERE id=?", (key,)).fetchone()
        require(row is not None and row[1] and retained(json.loads(row[0])["date"], now),
                "这批选题已超出五天保留范围或不存在")
        batch = json.loads(row[1])
        validate_manifest(batch)
        return batch, Path(row[2])

    def manifest(self, key, now=None, removed=()):
        from partial_selections import PartialSelections
        partial = PartialSelections(self.directory).record(key)
        if partial is not None:
            require(retained(partial["batch"]["date"], now), "增量批次已超过保留期限")
            return project(partial["batch"], removed)
        return project(self._batch_row(key, now)[0], removed)

    def records(self, now=None):
        with closing(self.db()) as db:
            return [(copy.deepcopy(row[1]), json.loads(row[2])) for row in self._rows(db, now) if row[2]]

    def all_batches(self, now=None):
        return [batch for _, batch in self.records(now)]

    def find_edition(self, edition, now=None):
        with closing(self.db()) as db:
            rows = self._rows(db, now)
        for key, data, raw, archive, _ in reversed(rows):
            if raw and data["edition"] == edition:
                path = Path(archive)
                require(path.parent == self.archives and checked_file(path, key), "历史批次原件不可用")
                return path
        return None

    def media(self, name, now=None):
        require(isinstance(name, str) and ASSET.fullmatch(name), "历史素材标识无效")
        member = "media/" + name
        matching = [(entry, batch) for entry, batch in self.records(now)
                    if member in validate_manifest(batch)]
        if not matching:
            from partial_selections import PartialSelections
            partials = PartialSelections(self.directory)
            for record in partials.records(now):
                if member in validate_manifest(record["batch"]):
                    return partials.asset(record, name)
        require(matching, "历史素材已过期或不存在")
        target = self.cache / name
        if checked_file(target, name.split(".", 1)[0]) and target.resolve().parent == self.cache:
            return target
        entry, _ = matching[0]
        _, archive = self._batch_row(entry["id"], now)
        require(archive.parent == self.archives and checked_file(archive, entry["id"]), "历史素材原件不可用")
        with tempfile.NamedTemporaryFile(dir=self.cache, suffix=".pending", delete=False) as handle:
            pending = Path(handle.name)
        try:
            with ZipFile(archive) as zipped, zipped.open(member) as incoming, pending.open("wb") as outgoing:
                shutil.copyfileobj(incoming, outgoing, 1024 * 1024)
            require(checked_file(pending, name.split(".", 1)[0]), "历史素材指纹不匹配")
            os.replace(pending, target)
            return target
        finally:
            pending.unlink(missing_ok=True)


def write_public_index(site, rows, *, current_edition, now=None):
    """Write compact manifests only; historical original media stays in Releases."""
    site = Path(site)
    folder = site / "data/history"
    folder.mkdir(parents=True, exist_ok=True)
    result = empty_index(now, current_edition)
    keep = set()
    for batch, sha, source in rows:
        if not retained(batch["date"], now):
            continue
        validate_manifest(batch)
        item = ready_entry(batch, sha, source, media_base=MEDIA_BASE)
        keep.add(sha + ".json")
        (folder / (sha + ".json")).write_text(
            json.dumps(batch, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
        result["entries"].append(item)
    for path in folder.glob("*.json"):
        if BATCH_ID.fullmatch(path.stem) and path.name not in keep and not path.is_symlink():
            path.unlink()
    result["entries"].sort(key=lambda item: (timestamp(item["updated_at"]), item["id"]), reverse=True)
    (site / "data/history.json").write_text(
        json.dumps(result, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    size = sum(path.stat().st_size for path in site.rglob("*") if path.is_file())
    require(size <= MAX_PUBLIC_SITE_BYTES, "当前素材与五天历史清单合计超出站点容量，请缩减本批素材后重试")
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("archives", nargs="+", type=Path)
    parser.add_argument("--directory", type=Path, default=default_directory())
    args = parser.parse_args()
    history = SelectionHistory(args.directory)
    for archive in args.archives:
        record = history.record_archive(archive, source="imported")
        print(f"{record['edition']} · {record['count']} 条 · {record['id'][:12]}")
    print(json.dumps(history.index(), ensure_ascii=False))


if __name__ == "__main__":
    main()
