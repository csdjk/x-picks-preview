"""Private, durable bookmark library. Never pruned with selection history."""
import hashlib
import json
import os
import sqlite3
import tempfile
from contextlib import closing
from datetime import datetime
from pathlib import Path

from batch import BEIJING, EVENT, MAX_SITE_BYTES, require, timestamp
from publication_history import ASSET, MEDIA_FIELDS, verified_asset

FOLDER = "x-picks-favorites"
API = "/api/favorites"


def identity(event, edition):
    require(isinstance(event, str) and EVENT.fullmatch(event), "选题标识无效")
    require(isinstance(edition, str) and len(edition) <= 50 and timestamp(edition).date().isoformat() == edition[:10],
            "选题版本无效")
    return event, edition


def assets_for(entry):
    """All retained paths must already be content-addressed local media."""
    result = {}
    for media in [entry.get("media"), *entry.get("attachments", [])]:
        if media is None:
            continue
        require(isinstance(media, dict), "收藏素材结构无效")
        for field in MEDIA_FIELDS:
            name = media.get(field)
            if name is None:
                continue
            require(isinstance(name, str) and name.startswith("media/") and ASSET.fullmatch(name[6:]),
                    "收藏素材不是已验证的本机文件")
            result[name] = Path(name).stem
    return result


class Favorites:
    def __init__(self, directory):
        self.directory = Path(directory).resolve()
        self.root = self.directory / FOLDER
        self.root.mkdir(parents=True, exist_ok=True)
        self.media_dir = self.root / "media"
        self.media_dir.mkdir(exist_ok=True)
        self.database = self.root / "favorites.sqlite3"
        with closing(self.db()) as db, db:
            db.execute("""CREATE TABLE IF NOT EXISTS favorites(
                event TEXT PRIMARY KEY, edition TEXT NOT NULL, saved_at TEXT NOT NULL,
                entry TEXT NOT NULL, active INTEGER NOT NULL CHECK(active IN (0,1)))""")

    def db(self):
        return sqlite3.connect(self.database, timeout=60)

    def _source(self, event, edition):
        from draft_bridge import find_entry, open_asset
        try:
            source, entry, known = find_entry(self.directory, edition[:10], event, edition, include_favorites=False)
        except ValueError:
            # A completed publication may have outlived the daily archive.
            # Its durable original snapshot and verified history-media are
            # trusted local records, not a browser-submitted object.
            root = self.directory / "x-picks-publications"
            for file in root.glob("job-*.json"):
                try:
                    job = json.loads(file.read_text(encoding="utf-8"))
                    if job.get("event") != event or job.get("edition") != edition:
                        continue
                    entry = job.get("entry_snapshot")
                    if not isinstance(entry, dict) or entry.get("id") != event:
                        continue
                    media = assets_for(entry)
                    saved = job.get("media_assets") or {}
                    if not all(saved.get(name) == Path(name).name
                               and verified_asset(root / "history-media", saved[name])
                               for name in media):
                        continue
                    return entry, media, lambda name: (root / "history-media" / saved[name]).open("rb")
                except (OSError, ValueError, KeyError, TypeError):
                    continue
            raise ValueError("本机没有保留这条选题的原始内容或素材，无法完整收藏。")
        media = assets_for(entry)
        # Imports can have additional attachments. Their files are validated by
        # open_asset just as their primary media is.
        for name, fingerprint in media.items():
            require(known.get(name) == fingerprint or Path(source).is_dir(), "原始素材指纹不一致")
        return entry, media, lambda name: open_asset(source, name)

    def _retain(self, name, fingerprint, opening):
        target = self.media_dir / Path(name).name
        if verified_asset(self.media_dir, target.name):
            return
        with tempfile.NamedTemporaryFile(dir=self.media_dir, suffix=".pending", delete=False) as handle:
            pending = Path(handle.name)
        try:
            sha = hashlib.sha256()
            total = 0
            with opening(name) as incoming, pending.open("wb") as output:
                while chunk := incoming.read(1024 * 1024):
                    total += len(chunk)
                    require(total <= MAX_SITE_BYTES, "收藏素材超过单文件容量")
                    sha.update(chunk)
                    output.write(chunk)
                output.flush()
                os.fsync(output.fileno())
            require(total > 0 and sha.hexdigest() == fingerprint, "收藏素材完整性校验失败")
            os.replace(pending, target)
        finally:
            pending.unlink(missing_ok=True)

    @staticmethod
    def _public(row, base_url):
        event, edition, saved_at, raw = row
        entry = json.loads(raw)
        for media in [entry.get("media"), *entry.get("attachments", [])]:
            if media:
                for field in MEDIA_FIELDS:
                    if media.get(field):
                        media[field] = base_url + API + "/media/" + Path(media[field]).name
        return {"id": event, "edition": edition, "saved_at": saved_at, "entry": entry}

    def list(self, base_url=""):
        with closing(self.db()) as db:
            rows = db.execute("SELECT event,edition,saved_at,entry FROM favorites WHERE active=1 ORDER BY saved_at DESC,event").fetchall()
            known = [row[0] for row in db.execute("SELECT event FROM favorites").fetchall()]
        return {"version": 1, "known": known, "items": [self._public(row, base_url) for row in rows]}

    def add(self, event, edition):
        identity(event, edition)
        with closing(self.db()) as db, db:
            db.execute("BEGIN IMMEDIATE")
            prior = db.execute("SELECT edition,entry,active FROM favorites WHERE event=?", (event,)).fetchone()
            if prior:
                # Preserve the first saved edition, even when the event appears
                # again in a later batch. Removing is a reversible soft toggle.
                entry = json.loads(prior[1])
                media = assets_for(entry)
                require(all(verified_asset(self.media_dir, Path(name).name) for name in media),
                        "已收藏素材缺失或已变化，请先检查本机收藏库")
                if not prior[2]:
                    db.execute("UPDATE favorites SET active=1,saved_at=? WHERE event=?",
                               (datetime.now(BEIJING).isoformat(), event))
                return
            entry, media, opening = self._source(event, edition)
            require(entry.get("id") == event, "收藏选题身份不一致")
            for name, fingerprint in media.items():
                self._retain(name, fingerprint, opening)
            db.execute("INSERT INTO favorites VALUES(?,?,?,?,1)", (event, edition, datetime.now(BEIJING).isoformat(),
                       json.dumps(entry, ensure_ascii=False, separators=(",", ":"))))

    def remove(self, event):
        require(isinstance(event, str) and EVENT.fullmatch(event), "选题标识无效")
        with closing(self.db()) as db, db:
            db.execute("UPDATE favorites SET active=0 WHERE event=?", (event,))

    def resolve(self, event, edition):
        identity(event, edition)
        with closing(self.db()) as db:
            row = db.execute("SELECT entry FROM favorites WHERE event=? AND edition=? AND active=1",
                             (event, edition)).fetchone()
        if row is None:
            return None
        entry = json.loads(row[0])
        media = assets_for(entry)
        require(all(verified_asset(self.media_dir, Path(name).name) for name in media), "收藏原始素材已损坏或丢失")
        return self.root, entry, media

    def media(self, name):
        require(isinstance(name, str) and ASSET.fullmatch(name), "收藏素材标识无效")
        # Expose only retained media referenced by an active bookmark.
        with closing(self.db()) as db:
            rows = db.execute("SELECT entry FROM favorites WHERE active=1").fetchall()
        require(any("media/" + name in assets_for(json.loads(row[0])) for row in rows), "收藏素材不存在")
        path = verified_asset(self.media_dir, name)
        require(path is not None, "收藏素材已损坏或丢失")
        return path


def saved_entry(directory, event, edition):
    if not (Path(directory) / FOLDER / "favorites.sqlite3").is_file():
        return None
    return Favorites(directory).resolve(event, edition)
