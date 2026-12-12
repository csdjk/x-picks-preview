"""Private, user-approved comment queue. Collection can run on a timer; sending cannot."""
from __future__ import annotations

import copy
import hashlib
import json
import os
import random
import re
import sqlite3
import subprocess
import sys
import threading
import uuid
from contextlib import contextmanager
from datetime import datetime, timedelta
from pathlib import Path
from urllib.parse import urlsplit

from analytics_service import BEIJING, atomic_json, instant, now, pid_alive

PROJECT = Path(__file__).resolve().parents[1]
DEFAULT_ROOT = PROJECT.parent / "Temp" / "x-picks-comments"
ID = re.compile(r"[a-z][a-z0-9-]{7,90}")
ACTIVE = {"queued", "preparing", "submitting", "reconciling"}
MANUAL_ACTIVE = {"manual_review", "manual_uncertain"}
QUEUE_STATES = ACTIVE | MANUAL_ACTIVE | {"uncertain"}
EDITABLE = {"ready", "failed"}
TABLES = {"kv", "items", "jobs", "collections"}
COMMENT_LIMITS = {"x": 100, "xhs": 50}
DRAFT_BATCH_MAX = 24
BATCH_ENQUEUE_MAX = 100
DEFAULT_LIMITS = {"x": 12, "xhs": 12}
MAX_READING_CANDIDATES = 100

def reading_limit(settings):
    n = settings.get("reading_limit")
    return n if type(n) is int and 1 <= n <= MAX_READING_CANDIDATES else MAX_READING_CANDIDATES

def comment_limit(platform, value):
    if platform not in COMMENT_LIMITS or type(value) is not int or not 1 <= value <= COMMENT_LIMITS[platform]:
        raise ValueError("评论数量设置无效")
    return value

def saved_limits(settings):
    raw = settings.get("limits")
    raw = raw if isinstance(raw, dict) else {}
    return {p: raw[p] if type(raw.get(p)) is int and 1 <= raw[p] <= COMMENT_LIMITS[p] else n
            for p, n in DEFAULT_LIMITS.items()}


def stamp_id(prefix):
    return prefix + "-" + uuid.uuid4().hex


def next_slot(at):
    local = at.astimezone(BEIJING)
    for day in range(2):
        for hour in (6, 12, 18):
            candidate = (local + timedelta(days=day)).replace(hour=hour, minute=0, second=0, microsecond=0)
            if candidate > local:
                return candidate.isoformat()


def digest(approval):
    value = {key: val for key, val in approval.items() if key != "digest"}
    return hashlib.sha256(json.dumps(value, ensure_ascii=False, sort_keys=True,
                                    separators=(",", ":"), allow_nan=False).encode("utf-8")).hexdigest()


def account(value, platform):
    if not isinstance(value, dict) or value.get("platform", platform) != platform:
        raise ValueError("评论账号尚未核实")
    result = {"platform": platform}
    for key in ("account_id", "profile_id", "handle", "display_name", "verified_at"):
        val = value.get(key, "")
        if not isinstance(val, str) or len(val) > 180 or any(ord(c) < 32 for c in val):
            raise ValueError("评论账号资料无效")
        result[key] = val
    if not result["account_id"] or not result["profile_id"] or not result["verified_at"]:
        raise ValueError("评论账号尚未核实")
    instant(result["verified_at"])
    return result


def same_account(first, second):
    return bool(first and second and all(first.get(k) == second.get(k)
                for k in ("platform", "account_id", "profile_id")))


def source_identity(platform, url):
    if not isinstance(url, str) or len(url) > 2048:
        raise ValueError("原帖地址无效")
    parsed = urlsplit(url)
    if parsed.scheme != "https" or parsed.username or parsed.password or parsed.port:
        raise ValueError("原帖地址无效")
    if platform == "x" and parsed.hostname in {"x.com", "www.x.com", "twitter.com", "www.twitter.com"}:
        match = re.fullmatch(r"/([A-Za-z0-9_]{1,15})/status/(\d{5,25})/?", parsed.path)
        if match:
            return match[2]
    if platform == "xhs" and parsed.hostname in {"www.xiaohongshu.com", "xiaohongshu.com"}:
        match = re.fullmatch(r"/(?:explore|discovery/item)/([a-fA-F0-9]{24})/?", parsed.path)
        if match:
            return match[1].lower()
    raise ValueError("请使用可核实的 X 或小红书原帖地址")


def draft_text(value, platform):
    if not isinstance(value, str):
        raise ValueError("评论不能为空")
    text = value.strip()
    limit = 280 if platform == "x" else 500
    if platform == "x":
        from comment_length import x_length
        measured = x_length(text)
        if not measured["valid"] or measured["weightedLength"] > limit:
            raise ValueError("评论超出 X 的 280 加权字符上限")
    if not text or (platform != "x" and len(text) > limit) or any(ord(c) < 32 and c not in "\n\t" for c in text):
        raise ValueError(f"评论应为 1 至 {limit} 个字符")
    return text


def console_python():
    executable = Path(sys.executable)
    if executable.name.lower() == "pythonw.exe" and executable.with_name("python.exe").is_file():
        return str(executable.with_name("python.exe"))
    return str(executable)


def launch_worker(root, kind, ident):
    directory = Path(root) / "workers" / ident
    directory.mkdir(parents=True, exist_ok=True)
    with (directory / "worker.log").open("a", encoding="utf-8") as log:
        process = subprocess.Popen(
            [console_python(), "-B", "-X", "utf8", str(PROJECT / "scripts/comment_worker.py"),
             "--root", str(root), "--kind", kind, "--job", ident],
            cwd=PROJECT, stdout=log, stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    return process.pid


class Comments:
    def __init__(self, root=DEFAULT_ROOT, *, clock=now, launcher=launch_worker,
                 liveness=pid_alive, randint=random.SystemRandom().randint):
        self.root = Path(root).resolve()
        if self.root == PROJECT or PROJECT in self.root.parents:
            raise ValueError("评论草稿与记录必须保存在公开项目以外")
        self.root.mkdir(parents=True, exist_ok=True)
        self.db = self.root / "comments.sqlite3"
        self.clock, self.launcher, self.liveness, self.randint = clock, launcher, liveness, randint
        self.stop = threading.Event()
        self.thread = None
        with self.transaction() as db:
            for table in TABLES:
                db.execute(f"CREATE TABLE IF NOT EXISTS {table} (id TEXT PRIMARY KEY, value TEXT NOT NULL)")
            if self.get(db, "settings") is None:
                self.put(db, "settings", {"enabled": True, "collection_times": ["06:00", "12:00", "18:00"],
                         "timezone": "Asia/Shanghai", "min_interval_seconds": 30, "max_interval_seconds": 60,
                         "next_run_at": next_slot(clock())})
                self.put(db, "queue", {"paused": False, "next_send_at": None, "message": ""})
                self.put(db, "accounts", {})
            if self.get(db, "manual_queue") is None:
                self.put(db, "manual_queue", {"paused": False, "sequence": 0, "message": ""})
            settings = self.get(db, "settings")
            if (settings.get("limits") != saved_limits(settings)
                    or settings.get("reading_limit") != reading_limit(settings)):
                settings["limits"] = saved_limits(settings)
                settings["reading_limit"] = reading_limit(settings)
                self.put(db, "settings", settings)

    @contextmanager
    def transaction(self):
        db = sqlite3.connect(self.db, timeout=15)
        try:
            db.execute("PRAGMA busy_timeout=15000")
            db.execute("BEGIN IMMEDIATE")
            yield db
            db.commit()
        except BaseException:
            db.rollback()
            raise
        finally:
            db.close()

    @staticmethod
    def get(db, ident, table="kv"):
        if table not in TABLES:
            raise ValueError("无效的数据表")
        if ident is None:
            return None
        if not isinstance(ident, str) or len(ident) > 150:
            raise ValueError("评论标识无效")
        row = db.execute(f"SELECT value FROM {table} WHERE id=?", (ident,)).fetchone()
        return json.loads(row[0]) if row else None

    @staticmethod
    def put(db, ident, value, table="kv"):
        if table not in TABLES:
            raise ValueError("无效的数据表")
        db.execute(f"INSERT OR REPLACE INTO {table} VALUES (?,?)",
                   (ident, json.dumps(value, ensure_ascii=False, allow_nan=False, separators=(",", ":"))))

    @staticmethod
    def rows(db, table):
        if table not in TABLES:
            raise ValueError("无效的数据表")
        return [json.loads(row[0]) for row in db.execute(f"SELECT value FROM {table}")]

    @staticmethod
    def public_job(job):
        if not job:
            return None
        value = {key: copy.deepcopy(job[key]) for key in
                 ("id", "candidate_id", "state", "message", "approved_at", "updated_at", "sent_at",
                  "receipt", "reconcile_requested", "manual", "manual_opened_at", "manual_reported_at") if key in job}
        if job.get("manual"):
            value["text"] = job["approval"]["text"]
        value["platform"] = job.get("approval", {}).get("platform")
        value["can_cancel"] = job["state"] == "queued" if job.get("manual") else job["state"] in {"queued", "preparing"}
        if value.get("state") in {"preparing", "submitting"}:
            value["state"] = "sending"
        return value

    def public_item(self, db, item):
        value = {key: copy.deepcopy(item[key]) for key in
                 ("id", "platform", "source_id", "source_url", "author", "author_handle", "text", "context",
                  "metrics", "media", "title", "draft", "revision", "state", "account", "reason",
                  "quality", "created_at", "updated_at", "observed_at", "published_at", "freshness_evidence",
                  "manual_only", "manual_reported_at", "review_staged") if key in item}
        if item.get("job_id"):
            value["job"] = self.public_job(self.get(db, item["job_id"], "jobs"))
        if value.get("state") in {"preparing", "submitting"}:
            value["state"] = "sending"
        return value

    @staticmethod
    def manual_order(jobs):
        return sorted((j for j in jobs if j.get("manual") is True and j.get("approval", {}).get("platform") == "xhs"),
                      key=lambda j: (j.get("manual_sequence", 0), j["approved_at"], j["id"]))

    def manual_status(self, db, jobs):
        q = self.get(db, "manual_queue") or {"paused": False, "message": ""}
        manual = self.manual_order(jobs)
        unresolved = any(j["state"] in MANUAL_ACTIVE for j in manual)
        legacy = [j for j in jobs if not j.get("manual") and j.get("approval", {}).get("platform") == "xhs"
                  and j["state"] in QUEUE_STATES]
        blocked = unresolved or any(j["state"] != "queued" for j in legacy)
        pending = next((j for j in manual if j["state"] == "queued"), None)
        return {"paused": bool(q["paused"]), "message": q.get("message", ""),
                "state": "paused" if q["paused"] else "review" if blocked else "waiting" if pending or legacy else "idle",
                "next_job_id": pending["id"] if pending and not blocked and not q["paused"] else None,
                "items": [self.public_job(j) for j in manual if j["state"] in QUEUE_STATES]
                         + [self.public_job(j) for j in legacy]}

    @staticmethod
    def collection_stats(value):
        if not isinstance(value, dict):
            return {}
        result = {k: value[k] for k in ("collected", "eligible", "included", "drafted", "model_skipped")
                  if type(value.get(k)) is int and 0 <= value[k] <= 1000}
        for key in ("filtered", "rejected"):
            raw = value.get(key)
            if isinstance(raw, dict):
                result[key] = {k: n for k, n in list(raw.items())[:30]
                               if isinstance(k, str) and re.fullmatch(r"[a-z_]{1,60}", k)
                               and type(n) is int and 0 <= n <= 1000}
        return result

    def status(self):
        with self.transaction() as db:
            items = self.rows(db, "items")
            jobs = sorted(self.rows(db, "jobs"), key=lambda row: row["approved_at"])
            q = self.get(db, "queue")
            running = next((j for j in jobs if j["state"] in {"preparing", "submitting", "reconciling"}), None)
            q["state"] = "sending" if running else "paused" if q["paused"] else "waiting" if any(
                j["state"] == "queued" and j.get("approval", {}).get("platform") == "x" for j in jobs) else "idle"
            q["items"] = [self.public_job(j) for j in jobs if not j.get("manual") and j["state"] in ACTIVE | {"uncertain"}]
            manual_queue = self.manual_status(db, jobs)
            collection = self.get(db, self.get(db, "latest_collection"), "collections")
            collection = {k: v for k, v in (collection or {"state": "idle"}).items()
                          if k in {"id", "state", "phase", "message", "updated_at", "count", "warnings", "coverage", "platform", "limit", "target_limit", "stats"}}
            # Legacy completed collections already contain the actual funnel
            # in their private draft snapshot; expose counts only.
            if not collection.get("stats") and collection.get("state") == "ready":
                ident = collection.get("id", "")
                if isinstance(ident, str) and ID.fullmatch(ident):
                    path = self.root / "collections" / ident / "drafts.json"
                    try:
                        if path.is_file() and not path.is_symlink() and path.stat().st_size <= 16 * 1024 * 1024:
                            data = json.loads(path.read_text(encoding="utf-8-sig"))
                            collection["stats"] = self.collection_stats(data.get("stats"))
                    except (OSError, ValueError, TypeError, AttributeError):
                        pass
            counts_by_platform = {
                platform: {"pending": sum(i["platform"] == platform and i["state"] in EDITABLE for i in items),
                           "queued": sum(j.get("approval", {}).get("platform") == platform and j["state"] in QUEUE_STATES for j in jobs),
                           "sent": sum(i["platform"] == platform and i["state"] == "sent" for i in items)}
                for platform in COMMENT_LIMITS}
            return {"version": 1, "review_queue_supported": True,
                    "review_count": sum(i["platform"] == "x" and i["state"] in EDITABLE
                                        and i.get("review_staged") is True for i in items),
                    "settings": self.get(db, "settings"), "accounts": self.get(db, "accounts"),
                    "collection": collection, "queue": q, "manual_queue": manual_queue, "counts_by_platform": counts_by_platform,
                    "counts": {"pending": sum(i["state"] in EDITABLE for i in items),
                               "queued": sum(j["state"] in QUEUE_STATES for j in jobs),
                               "sent": sum(i["state"] == "sent" for i in items)}}

    def reading_candidates(self):
        """Browse recent already-collected source material, with no draft or send operation."""
        from comment_drafts import build_input
        with self.transaction() as db:
            limit = reading_limit(self.get(db, "settings"))
            excluded = [i["source_url"] for i in self.rows(db, "items")]
        now_at = self.clock()
        paths = []
        # Only local collection snapshots; do not crawl additional posts or start workers.
        for path in (self.root / "collections").glob("*/collection.json"):
            try:
                if not path.is_symlink() and path.is_file() and path.stat().st_size <= 8 * 1024 * 1024:
                    paths.append((path.stat().st_mtime, path))
            except OSError:
                continue
        result, seen = [], set()
        for _, path in sorted(paths, reverse=True)[:40]:
            try:
                payload = json.loads(path.read_text(encoding="utf-8-sig"))
                if not isinstance(payload, dict):
                    continue
                rows = []
                for row in payload.get("posts", [])[:250]:
                    if not isinstance(row, dict) or row.get("platform") != "x":
                        continue
                    try:
                        observed = instant(row["observed_at"])
                        published = instant(row["published_at"]) if row.get("published_at") else observed
                        if not (now_at - timedelta(days=7) <= observed <= now_at + timedelta(minutes=5)
                                and now_at - timedelta(days=7) <= published <= now_at + timedelta(minutes=5)):
                            continue
                    except (ValueError, KeyError, TypeError, AttributeError):
                        continue
                    rows.append(row)
                context, sources, _ = build_input({**payload, "posts": rows}, existing_sources=excluded)
                for candidate in context["posts"]:
                    key = candidate["candidate_id"]
                    if key in seen:
                        continue
                    source = sources[key]
                    seen.add(key)
                    result.append({"id": key, "platform": "x", "source_url": source["source_url"],
                                   "author": candidate["author"], "text": candidate["source"]["text"],
                                   "published_at": candidate["published_at"], "observed_at": candidate["observed_at"]})
                    if len(result) >= limit:
                        return {"version": 1, "items": result, "limit": limit}
            except (OSError, ValueError, TypeError, AttributeError, KeyError):
                continue
        return {"version": 1, "items": result, "limit": limit}

    def items(self, view="pending", platform=None):
        if view == "candidates" and platform == "x":
            return self.reading_candidates()
        if view not in {"pending", "queue", "sent"} or platform not in {None, "x", "xhs"}:
            raise ValueError("评论筛选无效")
        states = {"pending": EDITABLE, "queue": QUEUE_STATES, "sent": {"sent"}}[view]
        with self.transaction() as db:
            rows = [self.public_item(db, item) for item in self.rows(db, "items")
                    if item["state"] in states and (not platform or item["platform"] == platform)]
            if view == "queue" and platform == "xhs":
                order = {job["id"]: i for i, job in enumerate(self.manual_order(self.rows(db, "jobs")))}
                rows.sort(key=lambda row: (0 if row["state"] in MANUAL_ACTIVE else 1,
                                           order.get(row.get("job", {}).get("id"), -1), row.get("updated_at", "")))
            else:
                rows.sort(key=lambda row: row.get("updated_at", ""), reverse=view != "queue")
        return {"version": 1, "items": rows}

    def existing_sources(self):
        with self.transaction() as db:
            return [item["source_url"] for item in self.rows(db, "items")]

    def item(self, ident):
        with self.transaction() as db:
            item = self.get(db, ident, "items")
            if not item:
                raise ValueError("这条评论已不存在")
            return self.public_item(db, item)

    def configure(self, enabled):
        if type(enabled) is not bool:
            raise ValueError("定时设置无效")
        with self.transaction() as db:
            settings = self.get(db, "settings")
            if enabled and not settings["enabled"]:
                settings["next_run_at"] = next_slot(self.clock())
            settings["enabled"] = enabled
            self.put(db, "settings", settings)
        return {"ok": True, "settings": settings}

    def configure_reading_limit(self, limit):
        if type(limit) is not int or not 1 <= limit <= MAX_READING_CANDIDATES:
            raise ValueError("候选浏览数量应为 1–100 的整数")
        with self.transaction() as db:
            settings = self.get(db, "settings")
            settings["reading_limit"] = limit
            self.put(db, "settings", settings)
        return {"ok": True, "settings": settings}

    def configure_limit(self, platform, limit):
        limit = comment_limit(platform, limit)
        with self.transaction() as db:
            settings = self.get(db, "settings")
            settings["limits"] = saved_limits(settings)
            settings["limits"][platform] = limit
            self.put(db, "settings", settings)
        return {"ok": True, "settings": settings}

    def collect(self, source="manual", platform="x"):
        if source not in {"manual", "scheduled"} or platform != "x":
            raise ValueError("仅 X 支持自动准备互动草稿；小红书请手动添加笔记")
        with self.transaction() as db:
            current = self.get(db, self.get(db, "latest_collection"), "collections")
            settings = self.get(db, "settings")
            if current and current["state"] in {"queued", "running"}:
                return {"ok": True, "collection": current}
            if source == "scheduled" and (not settings["enabled"] or instant(settings["next_run_at"]) > self.clock()
                    or current and current["state"] == "blocked"):
                return None
            # Reuse a blocked task's Space after a manual retry; never evade a handoff by creating another.
            cleanup_only = bool(current and current.get("workspace_cleanup_pending") and not current.get("workspace_closed"))
            if cleanup_only and source == "scheduled":
                return None
            reuse = current and (cleanup_only or current["state"] in {"failed", "blocked"}) and not current.get("workspace_closed")
            ident = current["id"] if reuse else stamp_id("collect")
            stamp = self.clock().isoformat()
            target = saved_limits(settings)["x"]
            pending = sum(i["platform"] == "x" and i["state"] in EDITABLE for i in self.rows(db, "items"))
            capacity = max(0, target - pending)
            # A collection targets the inventory deficit; model calls remain bounded.
            # Preparing drafts never creates approval records or sends comments.
            batch_limit = capacity
            if not cleanup_only and not batch_limit:
                settings["next_run_at"] = next_slot(self.clock())
                self.put(db, "settings", settings)
                if reuse:
                    return {"ok": True, "collection": current}
                task = {"id": ident, "state": "ready", "phase": "draft",
                        "message": f"已有 {pending} 条待审核草稿，达到目标 {target} 条",
                        "count": 0, "updated_at": stamp, "started_at": stamp,
                        "platform": "x", "limit": 0, "target_limit": target, "workspace_closed": True}
                self.put(db, ident, task, "collections")
                self.put(db, "latest_collection", ident)
                return {"ok": True, "collection": task}
            task = {"id": ident, "state": "queued", "phase": "cleanup" if cleanup_only else "collect",
                    "message": "正在核对上次工作区…" if cleanup_only else "正在读取合适的帖子…",
                    "updated_at": stamp, "started_at": stamp, "worker_pid": None, "source": source,
                    "attempt": current.get("attempt", 0) + 1 if reuse else 1,
                    "platform": "x", "limit": batch_limit or 1, "target_limit": target,
                    "resume_user_confirmed": source == "manual"}
            if cleanup_only:
                task.update(workspace_cleanup_pending=True, cleanup_only=True, workspace_closed=False,
                            count=current.get("count", 0), warnings=current.get("warnings", []),
                            coverage=current.get("coverage", []), stats=current.get("stats", {}))
            self.put(db, ident, task, "collections")
            self.put(db, "latest_collection", ident)
            settings["next_run_at"] = next_slot(self.clock())
            self.put(db, "settings", settings)
        try:
            pid = self.launcher(self.root, "collect", ident)
            with self.transaction() as db:
                current = self.get(db, ident, "collections")
                if current["started_at"] == stamp and current["state"] in {"queued", "running"}:
                    current["worker_pid"] = pid
                    self.put(db, ident, current, "collections")
        except Exception:
            self.collection_failed(ident, "采集未能启动，点击刷新可重试。")
        return {"ok": True, "collection": self.collection(ident)}

    def collection(self, ident):
        with self.transaction() as db:
            return self.get(db, ident, "collections")

    def claim_collection(self, ident):
        with self.transaction() as db:
            task = self.get(db, ident, "collections")
            if not task or task["state"] != "queued":
                return None
            task.update(state="running", worker_pid=os.getpid(), updated_at=self.clock().isoformat())
            self.put(db, ident, task, "collections")
            return task

    def collection_phase(self, ident, phase, message):
        with self.transaction() as db:
            task = self.get(db, ident, "collections")
            if task and task["state"] == "running":
                task.update(phase=phase, message=message, updated_at=self.clock().isoformat())
                self.put(db, ident, task, "collections")

    def collection_failed(self, ident, message, blocked=False):
        with self.transaction() as db:
            task = self.get(db, ident, "collections")
            if task and task["state"] in {"queued", "running"}:
                task.update(state="blocked" if blocked else "failed", message=(f"已保存 {task.get('count', 0)} 条草稿；" + message if task.get("count") else message)[:300],
                            updated_at=self.clock().isoformat())
                self.put(db, ident, task, "collections")

    def finish_collection_workspace(self, ident, *, closed, reason="", account_blocked=False):
        """Finish only the current collection's cleanup. No browser acquisition here."""
        with self.transaction() as db:
            task = self.get(db, ident, "collections")
            if not task or task["state"] != "running" or task["phase"] != "cleanup":
                return
            count = task.get("count", 0)
            task.update(state="ready" if closed else "blocked",
                        phase="draft" if closed or account_blocked else "cleanup",
                        workspace_closed=closed is True,
                        workspace_cleanup_pending=not closed and not account_blocked,
                        message=(f"新增 {count} 条评论草稿" if count else "暂时没有新的合适帖子") if closed
                                else ("草稿已保存，请在原工作区处理账号问题" if account_blocked
                                      else "草稿已保存，旧工作区待清理，请处理后刷新"),
                        updated_at=self.clock().isoformat())
            if not closed and reason:
                task["warnings"] = list(dict.fromkeys([*task.get("warnings", []), str(reason)[:200]]))[:20]
            self.put(db, ident, task, "collections")

    def collection_capacity(self, ident):
        with self.transaction() as db:
            task = self.get(db, ident, 'collections')
            if not task or task['state'] != 'running':
                return 0
            pending = sum(i['platform'] == 'x' and i['state'] in EDITABLE for i in self.rows(db, 'items'))
            remaining = max(0, task.get('limit', 12) - task.get('count', 0))
            return min(remaining, max(0, task.get('target_limit', 12) - pending))

    def import_drafts(self, result, *, collection_id=None, workspace_pending=False, more=False):
        warnings, accepted = list(result.get("warnings") or []), 0
        with self.transaction() as db:
            bindings = self.get(db, "accounts")
            task = self.get(db, collection_id, "collections") if collection_id else None
            if collection_id and (not task or task["state"] != "running"):
                raise RuntimeError("采集任务已结束")
            collection_limit = max(0, comment_limit("x", task.get("limit", 12)) - task.get("count", 0)) if task else None
            if task and "target_limit" in task:
                pending = sum(i["platform"] == "x" and i["state"] in EDITABLE for i in self.rows(db, "items"))
                collection_limit = min(collection_limit, max(0, comment_limit("x", task["target_limit"]) - pending))
            for platform, observed in (result.get("accounts") or {}).items():
                if platform not in {"x", "xhs"} or (task and platform != "x"):
                    continue
                verified = account(observed, platform)
                if bindings.get(platform) and not same_account(bindings[platform], verified):
                    raise RuntimeError("采集账号已改变，请核对原绑定账号")
                bindings[platform] = verified
            for raw in result.get("items", []):
                if collection_limit is not None and accepted >= collection_limit:
                    break
                try:
                    platform = raw["platform"]
                    if platform not in {"x", "xhs"} or (task and platform != "x"):
                        raise ValueError()
                    source = source_identity(platform, raw["source_url"])
                    if source != raw["source_id"]:
                        raise ValueError()
                    ident = platform + ":" + source
                    if self.get(db, ident, "items"):
                        continue
                    owner = account(raw["account"], platform)
                    if bindings.get(platform) and not same_account(bindings[platform], owner):
                        raise ValueError()
                    bindings[platform] = owner
                    draft = draft_text(raw["draft"], platform)
                    item = {key: copy.deepcopy(raw[key]) for key in
                            ("platform", "source_id", "source_url", "author", "author_handle", "text",
                             "context", "metrics", "media", "title", "reason", "quality", "observed_at", "published_at", "freshness_evidence") if key in raw}
                    item.update(id=ident, account=owner, draft=draft, revision=1, state="ready",
                                created_at=self.clock().isoformat(), updated_at=self.clock().isoformat())
                    if len(json.dumps(item, ensure_ascii=False)) > 120000:
                        raise ValueError()
                    self.put(db, ident, item, "items")
                    accepted += 1
                except (KeyError, ValueError, TypeError):
                    warnings.append("一条来源或账号资料不完整的草稿已跳过")
            self.put(db, "accounts", bindings)
            if collection_id:
                task = self.get(db, collection_id, "collections")
                if not task or task["state"] != "running":
                    raise RuntimeError("采集任务已结束")
                count = task.get("count", 0) + accepted
                stats = self.collection_stats(task.get("stats"))
                for k, value in self.collection_stats(result.get("stats")).items():
                    if isinstance(value, dict):
                        previous = stats.setdefault(k, {})
                        for reason, n in value.items():
                            previous[reason] = previous.get(reason, 0) + n
                    else:
                        stats[k] = stats.get(k, 0) + value
                running = more or workspace_pending
                task.update(state="running" if running else "ready",
                            phase="draft" if more or not workspace_pending else "cleanup",
                            message=f"已保存 {count} 条草稿，继续核验…" if more
                                    else "草稿已保存，正在关闭工作区…" if workspace_pending
                                    else (f"新增 {count} 条评论草稿" if count else "暂时没有新的合适帖子"),
                            count=count, warnings=list(dict.fromkeys([*task.get("warnings", []), *warnings]))[:20],
                            coverage=result.get("coverage") or task.get("coverage", []),
                            stats=stats, updated_at=self.clock().isoformat())
                if workspace_pending and not more:
                    task["workspace_cleanup_pending"] = True
                self.put(db, collection_id, task, "collections")
        return {"ok": True, "count": accepted}

    def add_note(self, url, text, draft=""):
        """Store only an explicitly selected note. Never crawl or enqueue it."""
        ident = "xhs:" + source_identity("xhs", url)
        if not isinstance(text, str) or not 1 <= len(text.strip()) <= 4000:
            raise ValueError("请填写笔记内容，最多 4000 字")
        if any(ord(c) < 32 and c not in "\n\t\r" for c in text):
            raise ValueError("笔记内容含无效字符")
        if not isinstance(draft, str):
            raise ValueError("草稿格式无效")
        draft = draft_text(draft, "xhs") if draft.strip() else ""
        with self.transaction() as db:
            if self.get(db, ident, "items"):
                raise RuntimeError("该笔记已有记录，请在待评论或历史中查看")
            owner = self.get(db, "accounts").get("xhs")
            stamp = self.clock().isoformat()
            item = {"id": ident, "platform": "xhs", "source_id": ident[4:], "source_url": url,
                    "text": text.strip(), "title": text.strip().splitlines()[0][:80],
                    "draft": draft, "revision": 1, "state": "ready", "manual_only": True,
                    "created_at": stamp, "updated_at": stamp}
            if owner:
                item["account"] = copy.deepcopy(owner)
            self.put(db, ident, item, "items")
            return {"ok": True, "item": self.public_item(db, item)}

    def enqueue_note(self, ident, revision, draft):
        """A queue entry is a frozen manual-publishing task, never a browser send job."""
        with self.transaction() as db:
            item = self._editable(db, ident, revision)
            if item["platform"] != "xhs":
                raise ValueError("此操作仅用于小红书")
            text = draft_text(draft, "xhs")
            source = source_identity("xhs", item["source_url"])
            if ident != "xhs:" + source or item["source_id"] != source:
                raise RuntimeError("笔记地址或标识已变化")
            if any(j["candidate_id"] == ident and j["state"] in QUEUE_STATES | {"sent"}
                   for j in self.rows(db, "jobs")):
                raise RuntimeError("该笔记已有待处理或已评论记录")
            stamp = self.clock().isoformat()
            job_id = stamp_id("manual-note")
            q = self.get(db, "manual_queue")
            q["sequence"] = int(q.get("sequence", 0)) + 1
            approval = {"id": job_id, "candidate_id": ident, "revision": revision,
                        "platform": "xhs", "source_id": source, "source_url": item["source_url"],
                        "text": text, "approved_at": stamp}
            approval["digest"] = digest(approval)
            job = {"id": job_id, "candidate_id": ident, "approval": approval, "manual": True,
                   "manual_sequence": q["sequence"], "state": "queued", "message": "等待逐条发布",
                   "approved_at": stamp, "updated_at": stamp}
            item.update(draft=text, revision=revision+1, state="queued", manual_only=True,
                        job_id=job_id, updated_at=stamp)
            self.put(db, "manual_queue", q)
            self.put(db, job_id, job, "jobs")
            self.put(db, ident, item, "items")
            return {"ok": True, "item": self.public_item(db, item), "job": self.public_job(job)}

    def _manual_job(self, db, job_id, revision):
        job = self.get(db, job_id, "jobs")
        if not job or job.get("manual") is not True:
            raise RuntimeError("该手动任务不存在")
        item = self.get(db, job["candidate_id"], "items")
        approval = job["approval"]
        if (type(revision) is not int or not item or item["revision"] != revision
                or item.get("job_id") != job_id or item["state"] != job["state"]
                or item["platform"] != "xhs" or approval["platform"] != "xhs"
                or approval["candidate_id"] != item["id"] or approval["id"] != job_id
                or approval["source_id"] != source_identity("xhs", item["source_url"])
                or approval["source_url"] != item["source_url"]
                or approval["text"] != item["draft"] or digest(approval) != approval["digest"]):
            raise RuntimeError("待发布快照已变化，请刷新后核对")
        return job, item

    def begin_note(self, job_id, revision):
        with self.transaction() as db:
            job, item = self._manual_job(db, job_id, revision)
            if job["state"] != "queued":
                raise RuntimeError("该笔记已经进入人工核对，请勿重复发布")
            q = self.manual_status(db, self.rows(db, "jobs"))
            if q["paused"]:
                raise RuntimeError("小红书队列已暂停")
            if q["next_job_id"] != job_id:
                raise RuntimeError("请先完成队首笔记或核实之前的评论结果")
            stamp = self.clock().isoformat()
            job.update(state="manual_review", manual_opened_at=stamp, updated_at=stamp,
                       message="等待你在原笔记确认并发布")
            item.update(state="manual_review", revision=revision+1, updated_at=stamp)
            self.put(db, job_id, job, "jobs")
            self.put(db, item["id"], item, "items")
            return {"ok": True, "item": self.public_item(db, item), "job": self.public_job(job)}

    def finish_note(self, job_id, revision, outcome):
        """Explicit human report; never construct a native publish receipt."""
        if outcome not in {"sent", "failed", "uncertain"}:
            raise ValueError("人工评论结果无效")
        with self.transaction() as db:
            job, item = self._manual_job(db, job_id, revision)
            if job["state"] not in MANUAL_ACTIVE:
                raise RuntimeError("请先进入该笔记的人工发布流程")
            stamp = self.clock().isoformat()
            q = self.get(db, "manual_queue")
            if outcome == "sent":
                job.update(state="sent", manual_reported_at=stamp, message="用户记录已评论（未自动核验）")
                item.update(state="sent", manual_reported_at=stamp)
                if q.get("message") == "有一条评论待人工核实":
                    q["message"] = "请手动继续队列" if q["paused"] else ""
            elif outcome == "failed":
                job.update(state="failed", message="用户确认未发送，草稿已保留")
                item["state"] = "failed"
                q.update(paused=True, message="未发送，草稿已保留")
            else:
                job.update(state="manual_uncertain", message="结果待人工核实，请勿重复发布")
                item["state"] = "manual_uncertain"
                q.update(paused=True, message="有一条评论待人工核实")
            job["updated_at"] = stamp
            item.update(revision=revision+1, updated_at=stamp, manual_only=True)
            self.put(db, "manual_queue", q)
            self.put(db, job_id, job, "jobs")
            self.put(db, item["id"], item, "items")
            return {"ok": True, "item": self.public_item(db, item), "job": self.public_job(job)}

    def pause_notes(self, paused):
        if type(paused) is not bool:
            raise ValueError("队列设置无效")
        with self.transaction() as db:
            q = self.get(db, "manual_queue")
            jobs = self.rows(db, "jobs")
            if not paused and any(j["state"] == "manual_uncertain" for j in self.manual_order(jobs)):
                raise RuntimeError("请先核实上一条评论结果")
            q.update(paused=paused, message="小红书队列已暂停" if paused else "")
            self.put(db, "manual_queue", q)
            return {"ok": True, "manual_queue": self.manual_status(db, jobs)}

    def mark_note_done(self, ident, revision, draft):
        """The user records a manually sent comment, not a verified native receipt."""
        with self.transaction() as db:
            item = self._editable(db, ident, revision)
            if item["platform"] != "xhs":
                raise ValueError("仅小红书手动笔记可记录完成")
            stamp = self.clock().isoformat()
            item.update(draft=draft_text(draft, "xhs"), revision=revision+1,
                        state="sent", manual_only=True, manual_reported_at=stamp, updated_at=stamp)
            self.put(db, ident, item, "items")
            return {"ok": True, "item": self.public_item(db, item)}

    def _editable(self, db, ident, revision):
        if not isinstance(ident, str) or len(ident) > 100 or type(revision) is not int:
            raise ValueError("评论版本无效")
        item = self.get(db, ident, "items")
        if not item:
            raise ValueError("这条评论已不存在")
        if item["revision"] != revision or item["state"] not in EDITABLE:
            raise RuntimeError("这条评论已变化，请刷新后查看")
        return item

    def stage_review(self, references, staged):
        """Organize saved X drafts only; never authorize submission."""
        if type(staged) is not bool or not isinstance(references, list) or not 1 <= len(references) <= 100:
            raise ValueError("请选择 1 至 100 条待审核评论")
        with self.transaction() as db:
            selected = []
            seen = set()
            for ref in references:
                if not isinstance(ref, dict) or set(ref) != {"id", "revision"}:
                    raise ValueError("待确认评论版本无效")
                item = self._editable(db, ref["id"], ref["revision"])
                if item["platform"] != "x" or item["id"] in seen:
                    raise ValueError("仅可整理不重复的 X 草稿")
                seen.add(item["id"])
                selected.append(item)
            # Validate all rows first; no jobs, approval records, launch or scheduler.
            for item in selected:
                if staged:
                    item["review_staged"] = True
                else:
                    item.pop("review_staged", None)
                self.put(db, item["id"], item, "items")
            return {"ok": True, "count": len(selected),
                    "review_count": sum(item["platform"] == "x" and item["state"] in EDITABLE
                                        and item.get("review_staged") is True for item in self.rows(db, "items")),
                    "items": [self.public_item(db, item) for item in selected]}

    def save(self, ident, revision, draft):
        with self.transaction() as db:
            item = self._editable(db, ident, revision)
            item.update(draft=draft_text(draft, item["platform"]), revision=revision + 1,
                        state="ready", updated_at=self.clock().isoformat())
            self.put(db, ident, item, "items")
            return {"ok": True, "item": self.public_item(db, item)}

    def skip(self, ident, revision):
        with self.transaction() as db:
            item = self._editable(db, ident, revision)
            item.pop("review_staged", None)
            item.update(state="skipped", revision=revision+1, updated_at=self.clock().isoformat())
            self.put(db, ident, item, "items")
            return {"ok": True, "item": self.public_item(db, item)}

    def restore(self, ident, revision):
        if type(revision) is not int:
            raise ValueError("评论版本无效")
        with self.transaction() as db:
            item = self.get(db, ident, "items")
            if not item or item["state"] != "skipped" or item["revision"] != revision:
                raise RuntimeError("这条评论已变化，无法撤销")
            item.update(state="ready", revision=revision+1, updated_at=self.clock().isoformat())
            self.put(db, ident, item, "items")
            return {"ok": True, "item": self.public_item(db, item)}

    def _enqueue(self, db, item, revision, text):
        """Write one approved draft as a queued job inside an open transaction."""
        job_id = stamp_id("comment")
        stamp = self.clock().isoformat()
        approval = {"id": job_id, "candidate_id": item["id"], "revision": revision,
                    "platform": item["platform"], "source_id": item["source_id"],
                    "source_url": item["source_url"], "text": text,
                    "account": copy.deepcopy(item["account"]), "approved_at": stamp}
        approval["digest"] = digest(approval)
        job = {"id": job_id, "candidate_id": item["id"], "approval": approval, "state": "queued",
               "approved_at": stamp, "updated_at": stamp, "message": "已加入队列", "token": uuid.uuid4().hex,
               "resume_user_confirmed": True,
               "submission_marker": str(self.root / "jobs" / job_id / "submission.json")}
        item.pop("review_staged", None)
        item.update(draft=text, revision=revision+1, state="queued", job_id=job_id, updated_at=stamp)
        self.put(db, job_id, job, "jobs")
        self.put(db, item["id"], item, "items")
        return job

    def enqueue(self, ident, revision, draft, account_id):
        with self.transaction() as db:
            item = self._editable(db, ident, revision)
            if item["platform"] != "x":
                raise ValueError("小红书请使用独立人工发布队列")
            bindings = self.get(db, "accounts")
            if not same_account(item["account"], bindings.get(item["platform"])) or account_id != item["account"]["account_id"]:
                raise RuntimeError("发布账号已变化，请核对账号后重试")
            text = draft_text(draft, item["platform"])
            job = self._enqueue(db, item, revision, text)
            result = {"ok": True, "item": self.public_item(db, item), "job": self.public_job(job)}
        self.kick()
        return result

    def enqueue_batch(self, references):
        """Queue several reviewed drafts at once; one bad row never blocks the rest."""
        if not isinstance(references, list) or not 1 <= len(references) <= BATCH_ENQUEUE_MAX:
            raise ValueError("请选择 1 至 100 条待评论草稿")
        queued, skipped, seen = [], [], set()
        with self.transaction() as db:
            bindings = self.get(db, "accounts")
            for ref in references:
                if not isinstance(ref, dict) or set(ref) != {"id", "revision", "draft", "account_id"}:
                    raise ValueError("待评论版本无效")
                ident, revision = ref["id"], ref["revision"]
                if not isinstance(ident, str) or len(ident) > 100 or type(revision) is not int or ident in seen:
                    raise ValueError("待评论版本无效")
                seen.add(ident)
                try:
                    item = self._editable(db, ident, revision)
                    if item["platform"] != "x":
                        raise ValueError("小红书请使用独立人工发布队列")
                    if (not same_account(item["account"], bindings.get(item["platform"]))
                            or ref["account_id"] != item["account"]["account_id"]):
                        raise RuntimeError("发布账号已变化，请核对账号后重试")
                    self._enqueue(db, item, revision, draft_text(ref["draft"], item["platform"]))
                except (ValueError, RuntimeError) as error:
                    skipped.append({"id": ident,
                                    "message": str(error)[:140] or "这条评论当前不能加入队列"})
                    continue
                queued.append(self.public_item(db, item))
        if queued:
            self.kick()
        return {"ok": True, "count": len(queued), "items": queued, "skipped": skipped}

    def cancel(self, job_id):
        with self.transaction() as db:
            job = self.get(db, job_id, "jobs")
            if not job or job["state"] not in {"queued", "preparing"} or (job.get("manual") and job["state"] != "queued"):
                raise RuntimeError("这条评论已进入提交或核验阶段，无法撤回队列")
            item = self.get(db, job["candidate_id"], "items")
            if job.get("manual"):
                job, item = self._manual_job(db, job_id, item["revision"])
            job.update(state="cancelled", message="已取消", updated_at=self.clock().isoformat())
            item.update(state="ready", revision=item["revision"]+1, updated_at=self.clock().isoformat())
            self.put(db, job_id, job, "jobs")
            self.put(db, item["id"], item, "items")
            return {"ok": True, "item": self.public_item(db, item), "job": self.public_job(job)}

    def pause(self, paused):
        with self.transaction() as db:
            q = self.get(db, "queue")
            q.update(paused=paused, message="队列已暂停" if paused else "")
            self.put(db, "queue", q)
        if not paused:
            self.kick()
        return {"ok": True, "queue": self.status()["queue"]}

    def reconcile(self, job_id):
        with self.transaction() as db:
            job = self.get(db, job_id, "jobs")
            if not job or job["state"] != "uncertain":
                raise RuntimeError("这条评论无需再次核验")
            job.update(reconcile_requested=True, resume_user_confirmed=True, updated_at=self.clock().isoformat())
            self.put(db, job_id, job, "jobs")
        self.kick()
        return {"ok": True}

    def kick(self):
        with self.transaction() as db:
            runner = self.get(db, "runner")
            if runner and runner["state"] in {"launching", "running"}:
                return runner
            jobs = self.rows(db, "jobs")
            q = self.get(db, "queue")
            if not any(j.get("reconcile_requested") for j in jobs) and (
                    q["paused"] or not any(j["state"] == "queued" and j.get("approval", {}).get("platform") == "x" for j in jobs)):
                return None
            # A preserved uncertain/login Space is reused; do not create an alternate profile.
            workspace = self.get(db, "workspace")
            if not workspace or workspace.get("closed"):
                owner = stamp_id("queue")
                workspace = {"owner": owner, "file": str(self.root / "queues" / owner / "browser-state.json"), "closed": False}
                self.put(db, "workspace", workspace)
            ident = stamp_id("runner")
            runner = {"id": ident, "state": "launching", "worker_pid": None,
                      "updated_at": self.clock().isoformat(), "workspace": workspace}
            self.put(db, "runner", runner)
        try:
            pid = self.launcher(self.root, "queue", ident)
            with self.transaction() as db:
                current = self.get(db, "runner")
                if current and current["id"] == ident and current["state"] in {"launching", "running"}:
                    current["worker_pid"] = pid
                    self.put(db, "runner", current)
        except Exception:
            with self.transaction() as db:
                current = self.get(db, "runner")
                if current and current["id"] == ident:
                    current.update(state="failed", message="队列未能启动")
                    self.put(db, "runner", current)
                q = self.get(db, "queue")
                q.update(paused=True, message="队列未能启动，点击继续重试")
                self.put(db, "queue", q)
        return runner

    def claim_runner(self, ident):
        with self.transaction() as db:
            runner = self.get(db, "runner")
            if not runner or runner["id"] != ident or runner["state"] != "launching":
                return None
            runner.update(state="running", worker_pid=os.getpid(), updated_at=self.clock().isoformat())
            self.put(db, "runner", runner)
            return runner

    def next_job(self, runner_id):
        with self.transaction() as db:
            runner = self.get(db, "runner")
            if not runner or runner["id"] != runner_id or runner["state"] != "running":
                return {"stop": True}
            runner["updated_at"] = self.clock().isoformat()
            self.put(db, "runner", runner)
            jobs = sorted(self.rows(db, "jobs"), key=lambda row: row["approved_at"])
            if any(j["state"] in {"preparing", "submitting", "reconciling"} for j in jobs):
                return {"stop": True}
            for job in jobs:
                if job["state"] == "uncertain" and job.get("reconcile_requested"):
                    job.update(state="reconciling", runner_id=runner_id, reconcile_requested=False, updated_at=self.clock().isoformat())
                    self.put(db, job["id"], job, "jobs")
                    return {"job": job, "action": "reconcile"}
            q = self.get(db, "queue")
            pending = next((j for j in jobs if j["state"] == "queued" and j.get("approval", {}).get("platform") == "x"), None)
            if q["paused"] or pending is None:
                return {"stop": True}
            delay = (instant(q["next_send_at"]) - self.clock()).total_seconds() if q.get("next_send_at") else 0
            if delay > 0:
                return {"wait": min(delay, 1)}
            pending.update(state="preparing", runner_id=runner_id, updated_at=self.clock().isoformat(), message="正在打开原帖…")
            item = self.get(db, pending["candidate_id"], "items")
            item.update(state="preparing", updated_at=self.clock().isoformat())
            self.put(db, pending["id"], pending, "jobs")
            self.put(db, item["id"], item, "items")
            return {"job": pending, "action": "submit"}

    def permit(self, job_id, token, approval_digest):
        with self.transaction() as db:
            job = self.get(db, job_id, "jobs")
            q = self.get(db, "queue")
            if not job or job.get("manual") or not isinstance(token, str) or token != job.get("token") or approval_digest != job["approval"]["digest"]:
                return {"allowed": False, "reason": "授权无效", "state": "denied"}
            if job.get("approval", {}).get("platform") != "x":
                return {"allowed": False, "reason": "小红书仅支持手动评论", "state": "denied"}
            if job["state"] != "preparing" or q["paused"]:
                return {"allowed": False, "reason": "评论已取消或队列已暂停", "state": job["state"]}
            if Path(job["submission_marker"]).exists():
                return {"allowed": False, "reason": "已存在提交记录，请先核验", "state": "uncertain"}
            expected = self.get(db, "accounts").get(job["approval"]["platform"])
            if not same_account(expected, job["approval"]["account"]) or digest(job["approval"]) != approval_digest:
                return {"allowed": False, "reason": "账号或评论内容已变化", "state": "denied"}
            stamp = self.clock().isoformat()
            job.update(state="submitting", submit_authorized_at=stamp, updated_at=stamp, message="正在提交并核验…")
            item = self.get(db, job["candidate_id"], "items")
            item.update(state="submitting", updated_at=stamp)
            self.put(db, job_id, job, "jobs")
            self.put(db, item["id"], item, "items")
            return {"allowed": True, "approval_digest": approval_digest}

    def finish_job(self, job_id, result):
        with self.transaction() as db:
            return self._finish_job(db, job_id, result)

    def _finish_job(self, db, job_id, result):
        job = self.get(db, job_id, "jobs")
        if not job or job["state"] not in {"preparing", "submitting", "reconciling"}:
            return
        item = self.get(db, job["candidate_id"], "items")
        state, prior = result.get("state"), job["state"]
        stamp = self.clock().isoformat()
        receipt = result.get("receipt")
        valid_receipt = False
        if state == "sent" and prior in {"submitting", "reconciling"} and isinstance(receipt, dict):
            try:
                valid_receipt = (receipt.get("platform") == job["approval"]["platform"]
                    and source_identity(receipt["platform"], receipt["source_url"]) == job["approval"]["source_id"]
                    and receipt.get("text") == job["approval"]["text"]
                    and same_account(receipt.get("account"), job["approval"]["account"])
                    and bool(receipt.get("evidence")) and bool(receipt.get("observed_at"))
                    and instant(receipt["observed_at"]) >= instant(job["approved_at"]) - timedelta(minutes=1))
            except (ValueError, KeyError, TypeError):
                pass
        submitted = prior in {"submitting", "reconciling"} or Path(job["submission_marker"]).exists()
        q = self.get(db, "queue")
        if valid_receipt:
            # Explicit public fields only; keep screenshots/files and browser tokens private.
            job["receipt"] = {k: receipt[k] for k in
                              ("platform", "source_url", "comment_url", "text", "account", "observed_at", "evidence")
                              if k in receipt}
            job.update(state="sent", sent_at=stamp, message="已评论")
            item["state"] = "sent"
        elif submitted or state in {"sent", "uncertain"}:
            job.update(state="uncertain", message="暂时无法确认是否发出，请核验后继续")
            item["state"] = "uncertain"
            q.update(paused=True, message="有一条评论待核验，队列已暂停")
        elif q["paused"] and state == "cancelled":
            job.update(state="queued", message="已暂停，等待继续")
            item["state"] = "queued"
        else:
            job.update(state="failed", message=str(result.get("message") or "评论未发出，可编辑后重试")[:200])
            item.update(state="failed", revision=item["revision"]+1)
            q.update(paused=True, message="评论未发出，队列已暂停")
        if submitted and prior != "reconciling":
            interval = self.randint(30, 60)
            q["next_send_at"] = (self.clock() + timedelta(seconds=interval)).isoformat()
            job["interval_seconds"] = interval
        job["updated_at"] = stamp
        item["updated_at"] = stamp
        self.put(db, job_id, job, "jobs")
        self.put(db, item["id"], item, "items")
        self.put(db, "queue", q)


    def finish_runner(self, ident, *, workspace_closed=False):
        with self.transaction() as db:
            runner = self.get(db, "runner")
            if runner and runner["id"] == ident:
                runner.update(state="done", updated_at=self.clock().isoformat())
                self.put(db, "runner", runner)
                if workspace_closed:
                    workspace = self.get(db, "workspace")
                    if workspace and workspace["owner"] == runner["workspace"]["owner"]:
                        workspace["closed"] = True
                        self.put(db, "workspace", workspace)

    def recover(self):
        with self.transaction() as db:
            collection = self.get(db, self.get(db, "latest_collection"), "collections")
            runner = self.get(db, "runner")
        if collection and collection["state"] in {"queued", "running"}:
            if (self.clock() - instant(collection["updated_at"])).total_seconds() > 120 and not self.liveness(collection.get("worker_pid")):
                with self.transaction() as db:
                    current = self.get(db, collection["id"], "collections")
                    if current and all(current.get(k) == collection.get(k) for k in
                                       ("state", "started_at", "attempt", "worker_pid", "updated_at")):
                        current.update(state="failed", message="上次采集中断，已保留草稿和工作区，点击刷新可继续",
                                       updated_at=self.clock().isoformat())
                        self.put(db, current["id"], current, "collections")
        if not runner or runner["state"] not in {"launching", "running"}:
            return
        if (self.clock() - instant(runner["updated_at"])).total_seconds() <= 30 or self.liveness(runner.get("worker_pid")):
            return
        with self.transaction() as db:
            current = self.get(db, "runner")
            if not current or any(current.get(k) != runner.get(k) for k in ("id", "state", "worker_pid", "updated_at")):
                return
            jobs = [j for j in self.rows(db, "jobs")
                    if j.get("runner_id") == runner["id"] and j["state"] in {"preparing", "submitting", "reconciling"}]
            for job in jobs:
                self._finish_job(db, job["id"], {"state": "uncertain" if job["state"] != "preparing" else "failed",
                                               "message": "上次发送中断，已保留记录"})
            current.update(state="done", updated_at=self.clock().isoformat())
            self.put(db, "runner", current)

    def tick(self):
        self.recover()
        self.collect("scheduled")
        self.kick()

    def start_scheduler(self):
        if self.thread and self.thread.is_alive():
            return
        def loop():
            while not self.stop.is_set():
                try:
                    self.tick()
                except Exception:
                    pass
                self.stop.wait(3)
        self.thread = threading.Thread(target=loop, name="x-picks-comments", daemon=True)
        self.thread.start()

    def close(self):
        self.stop.set()
        if self.thread:
            self.thread.join(timeout=2)
