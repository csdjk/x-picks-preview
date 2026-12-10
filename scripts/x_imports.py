"""Private single-post imports. They never enter the daily edition or the send queue."""
import json
import re
import sqlite3
import tempfile
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from datetime import datetime
from pathlib import Path
from urllib.parse import parse_qsl, urlsplit

from batch import BEIJING, EVENT, FORMAT, require
from platform_copy import PLATFORM_ORDER, default_copy, validate_copy
from publication_history import ASSET, MEDIA_FIELDS, retain_asset, verified_asset


POST_ID = re.compile(r"[0-9]{1,20}")
FOLDER = "x-picks-imports"
API = "/api/x-import"
DB = "imports.sqlite3"


def _database(path):
    connection = sqlite3.connect(path, timeout=5, isolation_level=None)
    connection.row_factory = sqlite3.Row
    return closing(connection)


def _asset_name(value):
    require(isinstance(value, str) and value.startswith("media/") and ASSET.fullmatch(value[6:]),
            "原帖素材路径无效。")
    return value[6:]


def _assets(media):
    return {media[k]: Path(_asset_name(media[k])).stem for k in MEDIA_FIELDS if media.get(k)}


def imported_entry(directory, event, edition):
    """Resolve by both identities. Clients never supply a path, copy source or media URL."""
    root = Path(directory) / FOLDER
    if not (root / DB).is_file():
        return None
    try:
        with _database(root / DB) as db:
            row = db.execute("SELECT entry FROM imports WHERE edition=? AND state='ready'", (edition,)).fetchone()
            if row is None and db.execute(
                    "SELECT 1 FROM sqlite_master WHERE type='table' AND name='import_versions'").fetchone():
                row = db.execute("SELECT entry FROM import_versions WHERE edition=?", (edition,)).fetchone()
    except sqlite3.Error as exc:
        raise OSError("无法读取本机导入记录。") from exc
    if row is None:
        return None
    entry = json.loads(row["entry"])
    require(entry.get("id") == event, "选题与导入版本不符。")
    return root, entry, _assets(entry.get("media") or {})


def _link(value):
    try:
        url = urlsplit(value)
        return (url.scheme in {"https", "http"} and url.hostname and not url.username and not url.password
                and not re.search(r"[\s\\\x00-\x1f]", value))
    except (TypeError, AttributeError, ValueError):
        return False


def _to_public(row):
    result = dict(row)
    raw = result.pop("entry", None)
    if raw:
        entry = result["entry"] = json.loads(raw)
        for media in [entry.get("media"), *entry.get("attachments", [])]:
            for field in MEDIA_FIELDS:
                if media and media.get(field):
                    media[field] = API + "/media/" + _asset_name(media[field])
    return result


def _matches(entry, ident):
    if not isinstance(entry, dict):
        return False
    for value in ((entry.get("showcase") or {}).get("post"), (entry.get("media") or {}).get("source"), entry.get("url")):
        if isinstance(value, str) and re.fullmatch(
                r"https?://(?:(?:mobile|www)\.)?(?:x|twitter)\.com/(?:\w+|i/web)/status/" + ident + r"(?:[/?#].*)?",
                value, re.I):
            return True
    return False


def prior_event(server, ident):
    # Share the original selection's durable locks, even if a new edition was generated.
    for record in server.publisher.history()["items"]:
        if _matches(record.get("entry"), ident):
            return record["event"]
    site = getattr(server, "preview_site", None)
    if site and site.active:
        daily = json.loads((site.active / "data/latest.json").read_text(encoding="utf-8"))
        return next((e["id"] for e in daily["items"] if _matches(e, ident)), None)
    return None


class XImports:
    def __init__(self, directory, *, resolve=None, fetch=None, generate=None):
        self.root = Path(directory) / FOLDER
        self.root.mkdir(parents=True, exist_ok=True)
        self.db = self.root / DB
        self.resolve = resolve
        self.fetch = fetch
        self.generate = generate
        self.lock = threading.Lock()
        self.worker = ThreadPoolExecutor(max_workers=1, thread_name_prefix="x-import")
        with _database(self.db) as db:
            db.execute("""CREATE TABLE IF NOT EXISTS imports (
                id TEXT PRIMARY KEY, url TEXT NOT NULL, edition TEXT UNIQUE NOT NULL,
                state TEXT NOT NULL, message TEXT NOT NULL, updated_at REAL NOT NULL, entry TEXT)""")
            db.execute("""CREATE TABLE IF NOT EXISTS import_versions (
                edition TEXT PRIMARY KEY, id TEXT NOT NULL, entry TEXT NOT NULL)""")
            db.execute("""UPDATE imports SET state='error', message='上次导入中断，请重试。', updated_at=?
                          WHERE state IN ('queued','running')""", (time.time(),))

    def close(self):
        self.worker.shutdown(wait=True)

    def status(self, ident=None):
        with _database(self.db) as db:
            if ident is None:
                return {"items": [_to_public(row) for row in db.execute("SELECT * FROM imports ORDER BY updated_at DESC")]}
            require(isinstance(ident, str) and POST_ID.fullmatch(ident), "帖子标识无效。")
            row = db.execute("SELECT * FROM imports WHERE id=?", (ident,)).fetchone()
            require(row, "未找到这条导入记录。")
            return _to_public(row)

    def media(self, name):
        path = verified_asset(self.root / "media", name)
        require(path, "这条导入素材不可用。")
        return path

    def start(self, raw, *, regenerate=False):
        from x_import_source import normalize_x_url
        require(isinstance(raw, str) and 0 < len(raw) <= 4096, "请粘贴一条 X 帖子链接。")
        url = normalize_x_url(raw.strip())
        ident = url.rsplit("/", 1)[-1]
        require(POST_ID.fullmatch(ident), "请输入有效的 X 帖子链接。")
        with self.lock, _database(self.db) as db:
            db.execute("BEGIN IMMEDIATE")
            row = db.execute("SELECT * FROM imports WHERE id=?", (ident,)).fetchone()
            if row and (row["state"] in ("running", "queued") or
                        (row["state"] == "ready" and not regenerate)):
                return _to_public(row)
            previous = None
            if row and row["state"] == "ready" and row["entry"]:
                previous = json.loads(row["entry"])
                db.execute("INSERT OR IGNORE INTO import_versions(edition,id,entry) VALUES (?,?,?)",
                           (row["edition"], ident, row["entry"]))
            elif row:
                archived = db.execute("SELECT entry FROM import_versions WHERE id=? ORDER BY edition DESC LIMIT 1",
                                      (ident,)).fetchone()
                if archived:
                    previous = json.loads(archived["entry"])
            count = db.execute("SELECT count(*) FROM imports WHERE state IN ('queued','running')").fetchone()[0]
            require(count < 10, "导入队列已满，请等待当前任务完成。")
            edition = datetime.now(BEIJING).isoformat(timespec="microseconds")
            db.execute("""INSERT OR REPLACE INTO imports (id,url,edition,state,message,updated_at)
                          VALUES (?,?,?,'queued','正在等待导入…',?)""", (ident, url, edition, time.time()))
            db.commit()
            self.worker.submit(self._run, ident, url, edition, previous.get("id") if previous else None)
            return self.status(ident)

    def _save(self, ident, edition, state, message, entry=None, url=None):
        data = json.dumps(entry, ensure_ascii=False) if entry else None
        with _database(self.db) as db:
            db.execute("""UPDATE imports SET state=?,message=?,updated_at=?,entry=?,url=coalesce(?,url)
                          WHERE id=? AND edition=?""", (state, message, time.time(), data, url, ident, edition))

    def _run(self, ident, url, edition, previous_event=None):
        try:
            from x_import_source import fetch_x_post, normalize_x_url
            from x_import_copy import build_copy
            self._save(ident, edition, "running", "正在读取原帖、下载素材…")
            with tempfile.TemporaryDirectory(dir=self.root, prefix="staging-") as work:
                stage = Path(work)
                post = (self.fetch or fetch_x_post)(url, stage)
                source = normalize_x_url(post["url"])
                require(post["id"] == ident and source.rsplit("/", 1)[-1] == ident, "解析结果与原帖不一致。")
                media = post.get("media")
                attachments = post.get("attachments") or ([media] if media else [])
                checked = {}
                for asset in [*attachments, *([media] if media else [])]:
                    name = _asset_name(asset["path"])
                    require(FORMAT[Path(name).suffix] == asset["type"], "原帖素材格式不一致。")
                    asset["source"] = source
                    for path in _assets(asset):
                        if path not in checked:
                            file = verified_asset(stage / "media", _asset_name(path))
                            require(file is not None, "原帖素材校验失败，请重新导入。")
                            checked[path] = file
                post["media_file"] = str(checked[media["path"]]) if media else None
                post["poster_file"] = str(checked[media["poster"]]) if media and media.get("poster") else None
                self._save(ident, edition, "running", "素材已核对，正在生成各平台的中文文案…", url=source)
                generated = (self.generate or build_copy)(post)
                generated_ai = generated.pop("ai_generated", False) is True
                if media:
                    media["ai_generated"] = generated_ai
                event = previous_event or (self.resolve and self.resolve(ident)) or "x-import-" + ident
                require(EVENT.fullmatch(event), "选题标识无效。")
                entry = {**generated, "id": event, "media": media, "attachments": attachments,
                         "original": False, "showcase": {"post": source, "observed_at": edition}}
                if type(post.get("views")) is int and post["views"] >= 0:
                    entry["showcase"]["views"] = post["views"]
                links = [entry["url"], *[s["url"] for s in entry.get("sources", [])]]
                if entry.get("repository"):
                    links.append(entry["repository"]["url"])
                require(all(_link(link) for link in links), "转稿中的来源链接无效，请重试。")
                validate_copy(default_copy(entry, PLATFORM_ORDER), PLATFORM_ORDER)
                for path, file in checked.items():
                    retain_asset(self.root / "media", file, Path(path).stem)
                self._save(ident, edition, "ready", "已生成文案，可编辑后发布。", entry, source)
        except (ValueError, RuntimeError) as exc:
            self._save(ident, edition, "error", str(exc)[:240] or "导入失败，请重试。")
        except Exception:
            self._save(ident, edition, "error", "未能完成转稿，请检查本机服务后重试。")


def handle(handler, method):
    parsed = urlsplit(handler.path)
    try:
        service = handler.server.x_imports
        if method == "GET":
            query = parse_qsl(parsed.query, keep_blank_values=True, strict_parsing=True, max_num_fields=1)
            require(not query or query[0][0] == "id", "导入查询格式无效。")
            handler._json(200, service.status(query[0][1] if query else None))
            return
        if handler.headers.get("X-X-Picks-Action") != "x-import":
            handler._json(403, {"message": "请从选题页的导入入口操作。"})
            return
        if handler.headers.get_content_type() != "application/json":
            handler._json(415, {"message": "请使用 JSON 格式。"})
            return
        size = int(handler.headers.get("Content-Length", "0"))
        require(not parsed.query and 0 < size <= 8192 and "Transfer-Encoding" not in handler.headers,
                "导入请求过大或格式无效。")

        def unique(pairs):
            keys = [key for key, _ in pairs]
            require(len(keys) == len(set(keys)) and set(keys) in ({"url"}, {"url", "regenerate"}),
                    "请只提交一条 X 帖子链接及可选的重新转稿标记。")
            return dict(pairs)
        body = json.loads(handler.rfile.read(size).decode("utf-8"), object_pairs_hook=unique)
        require(isinstance(body, dict) and type(body.get("regenerate", False)) is bool,
                "请提交有效的 X 帖子链接。")
        job = service.start(body["url"], regenerate=body.get("regenerate", False))
        handler._json(202 if job["state"] in {"running", "queued"} else 200, job)
    except (UnicodeError, json.JSONDecodeError, TypeError, RecursionError):
        handler._json(400, {"message": "导入请求格式无效。"})
    except ValueError as exc:
        handler._json(400, {"message": str(exc)[:200] or "链接格式无效。"})
    except (sqlite3.Error, RuntimeError, OSError, AttributeError):
        handler._json(503, {"message": "暂时无法读取本机导入服务。"})
