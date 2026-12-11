"""Private analytics job store, cadence and bounded selection preferences."""
from __future__ import annotations

import copy
import ctypes
import json
import math
import os
import re
import sqlite3
import subprocess
import sys
import threading
import uuid
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from pathlib import Path

PROJECT = Path(__file__).resolve().parents[1]
DEFAULT_ROOT = PROJECT.parent / "Temp" / "x-picks-analytics"
BEIJING = timezone(timedelta(hours=8))
IDENT = re.compile(r"[a-z0-9][a-z0-9-]{7,100}")
ACTIVE = {"queued", "running"}
ALLOWED = {"scope": {"game", "ai", "github", "art"}, "media_type": {"video", "image", "text", "mixed"}}


def now():
    return datetime.now(BEIJING)


def instant(value):
    result = datetime.fromisoformat(value.replace("Z", "+00:00"))
    if result.tzinfo is None:
        raise ValueError("复盘时间必须含时区")
    return result.astimezone(BEIJING)


def private_root(directory):
    path = Path(directory).resolve()
    if path == PROJECT or PROJECT in path.parents:
        raise ValueError("复盘数据必须保存在公开项目以外")
    path.mkdir(parents=True, exist_ok=True)
    return path


def pid_alive(pid):
    if type(pid) is not int or pid <= 0:
        return False
    if os.name == "nt":
        kernel = ctypes.windll.kernel32
        kernel.OpenProcess.restype = ctypes.c_void_p
        handle = kernel.OpenProcess(0x1000, False, pid)
        if not handle:
            return False
        try:
            code = ctypes.c_ulong()
            return bool(kernel.GetExitCodeProcess(ctypes.c_void_p(handle), ctypes.byref(code)) and code.value == 259)
        finally:
            kernel.CloseHandle(ctypes.c_void_p(handle))
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True


def atomic_json(path, value):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    pending = path.with_name(path.name + "." + uuid.uuid4().hex + ".tmp")
    try:
        pending.write_text(json.dumps(value, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        os.replace(pending, path)
    finally:
        pending.unlink(missing_ok=True)


def launch_worker(root, ident):
    directory = Path(root) / "jobs" / ident
    directory.mkdir(parents=True, exist_ok=True)
    with (directory / "worker.log").open("a", encoding="utf-8") as log:
        process = subprocess.Popen(
            [sys.executable, "-B", str(PROJECT / "scripts/analytics_worker.py"), "--root", str(root), "--job", ident],
            cwd=PROJECT, stdout=log, stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    return process.pid


class Analytics:
    def __init__(self, root=DEFAULT_ROOT, *, launcher=launch_worker, clock=now, liveness=pid_alive):
        self.root = private_root(root)
        self.db = self.root / "analytics.sqlite3"
        self.reports = self.root / "reports"
        self.clock, self.launcher, self.liveness = clock, launcher, liveness
        self.stop = threading.Event()
        self.thread = None
        with self.transaction() as db:
            db.execute("CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)")
            db.execute("CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY, value TEXT NOT NULL)")
            db.execute("CREATE TABLE IF NOT EXISTS report_index (id TEXT PRIMARY KEY, value TEXT NOT NULL)")
            db.execute("CREATE TABLE IF NOT EXISTS report_data (id TEXT PRIMARY KEY, value TEXT NOT NULL)")
            if not self.get(db, "settings"):
                self.put(db, "settings", {"enabled": True, "interval_days": 3,
                         "next_run_at": (clock() + timedelta(days=3)).isoformat(), "account_handle": None})
            if not self.get(db, "policy"):
                self.put(db, "policy", {"revision": "initial", "report_id": None, "weights": {},
                                        "entries": [], "history": [], "rolled_back_reports": []})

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
    def get(db, key, table="kv"):
        row = db.execute(f"SELECT value FROM {table} WHERE {'id' if table != 'kv' else 'key'}=?", (key,)).fetchone()
        return json.loads(row[0]) if row else None

    @staticmethod
    def put(db, key, value, table="kv"):
        db.execute(f"INSERT OR REPLACE INTO {table} VALUES (?,?)",
                   (key, json.dumps(value, ensure_ascii=False, separators=(",", ":"))))

    def _latest(self, db):
        return self.get(db, self.get(db, "latest_job"), "jobs")

    @staticmethod
    def public_job(job):
        return {key: job[key] for key in ("id", "state", "phase", "message", "report_id",
                "started_at", "updated_at", "source", "progress") if key in job} if job else None

    def _effective(self, policy):
        result = copy.deepcopy(policy)
        result["entries"] = [entry for entry in policy.get("entries", [])
                             if instant(entry["expires_at"]) > self.clock()]
        result["weights"] = {}
        for entry in result["entries"]:
            result["weights"].setdefault(entry["dimension"], {})[entry["value"]] = entry["new_weight"]
        return result

    def status(self):
        with self.transaction() as db:
            settings = self.get(db, "settings")
            job = self._latest(db)
            policy = self._effective(self.get(db, "policy"))
            latest = self.get(db, "latest_report")
        public_settings = {key: settings[key] for key in ("enabled", "interval_days", "next_run_at")}
        if job and job["state"] == "blocked":
            public_settings["next_run_at"] = None
        return {"version": 1, "settings": public_settings,
                "job": self.public_job(job), "latest_report_id": latest,
                "active_strategy": {"revision": policy["revision"], "report_id": policy["report_id"],
                                    "entries": [{key: entry[key] for key in ("dimension", "value", "label", "previous_weight",
                                                                             "new_weight", "expires_at", "report_id") if key in entry}
                                                for entry in policy["entries"]]}
                if policy["entries"] and policy.get("report_id") else None,
                "strategy_history": [{"revision": item.get("revision"), "report_id": item.get("report_id"), "rolled_back": False}
                                     for item in reversed(policy.get("history", [])[-30:])]
                                    + [{"report_id": ident, "rolled_back": True}
                                       for ident in reversed(policy.get("rolled_back_reports", [])[-30:])]}

    def policy(self):
        with self.transaction() as db:
            return self._effective(self.get(db, "policy"))

    def settings(self, enabled, interval_days):
        if type(enabled) is not bool or type(interval_days) is not int or not 1 <= interval_days <= 30:
            raise ValueError("复盘周期应为 1 至 30 天")
        with self.transaction() as db:
            settings = self.get(db, "settings")
            changed = settings["interval_days"] != interval_days or not settings["enabled"] and enabled
            settings.update(enabled=enabled, interval_days=interval_days)
            if changed:
                settings["next_run_at"] = (self.clock() + timedelta(days=interval_days)).isoformat()
            self.put(db, "settings", settings)
        return self.status()

    def start(self, source="manual"):
        if source not in {"manual", "scheduled"}:
            raise ValueError("复盘来源无效")
        with self.transaction() as db:
            previous = self._latest(db)
            settings = self.get(db, "settings")
            if previous and previous["state"] in ACTIVE:
                return self.public_job(previous)
            if source == "scheduled":
                if (not settings["enabled"] or instant(settings["next_run_at"]) > self.clock()
                        or previous and previous["state"] == "blocked"):
                    return None
            reuse = previous and previous["state"] in {"failed", "blocked"}
            ident = previous["id"] if reuse else "review-" + uuid.uuid4().hex
            stamp = self.clock().isoformat()
            report_id = self.clock().strftime("review-%Y%m%d-%H%M%S-") + uuid.uuid4().hex[:8]
            job = {"id": ident, "state": "queued", "phase": "collect", "message": "正在准备读取 X 数据…",
                   "source": source, "started_at": stamp, "updated_at": stamp, "report_id": report_id,
                   "attempt": previous.get("attempt", 0) + 1 if reuse else 1,
                   "resume_user_confirmed": source == "manual", "worker_pid": None}
            self.put(db, ident, job, "jobs")
            self.put(db, "latest_job", ident)
        try:
            pid = self.launcher(self.root, ident)
            with self.transaction() as db:
                current = self.get(db, ident, "jobs")
                if current["report_id"] == report_id and current["state"] in ACTIVE:
                    current["worker_pid"] = pid
                    self.put(db, ident, current, "jobs")
        except Exception:
            self.fail(ident, "复盘进程未能启动。已保留记录，可重试。")
        with self.transaction() as db:
            return self.public_job(self.get(db, ident, "jobs"))

    def job(self, ident):
        if not isinstance(ident, str) or not IDENT.fullmatch(ident):
            raise ValueError("复盘任务标识无效")
        with self.transaction() as db:
            job = self.get(db, ident, "jobs")
        if not job:
            raise ValueError("没有找到这次复盘")
        return job

    def update_job(self, ident, **changes):
        allowed = {"state", "phase", "message", "worker_pid", "progress"}
        if set(changes) - allowed:
            raise ValueError("复盘状态字段无效")
        with self.transaction() as db:
            job = self.get(db, ident, "jobs")
            if not job or job["state"] not in ACTIVE:
                raise RuntimeError("复盘已结束")
            job.update(changes, updated_at=self.clock().isoformat())
            self.put(db, ident, job, "jobs")
        return job

    def account(self, observed_handles=()):
        handles = {value.lower().removeprefix("@") for value in observed_handles}
        if any(not re.fullmatch(r"[a-z0-9_]{1,15}", value) for value in handles) or len(handles) > 1:
            raise ValueError("发布回执中包含不同的 X 账号，请先核实账号")
        with self.transaction() as db:
            settings = self.get(db, "settings")
            owner = settings.get("account_handle")
            if owner and handles and owner not in handles:
                raise ValueError("已发记录与本机复盘账号不一致")
            owner = owner or next(iter(handles), None)
            if not owner:
                raise ValueError("尚无可核实的 X 发布回执，无法判断要分析的账号")
            settings["account_handle"] = owner
            self.put(db, "settings", settings)
        return owner

    def report_list(self):
        with self.transaction() as db:
            rows = [json.loads(row[0]) for row in db.execute("SELECT value FROM report_index")]
        rows.sort(key=lambda row: (row["created_at"], row["id"]), reverse=True)
        return {"version": 1, "items": rows}

    def report(self, ident):
        from analytics_report import load_report, save_report
        if not isinstance(ident, str) or not IDENT.fullmatch(ident):
            raise ValueError("报告标识无效")
        with self.transaction() as db:
            row = self.get(db, ident, "report_index")
            report = self.get(db, ident, "report_data")
        if not row:
            raise FileNotFoundError("没有找到这份报告")
        report = report or load_report(self.reports, ident)
        try:
            save_report(self.reports, report, repair_exports=True)
        except (OSError, ValueError):
            pass  # The transactionally stored report remains readable/downloadable.
        active = {(entry.get("report_id"), entry["dimension"], entry["value"])
                  for entry in self.policy()["entries"]}
        for change in report.get("strategy_changes", []):
            if change.get("applied"):
                change["active"] = (ident, change.get("dimension"), change.get("value")) in active
        return report

    def previous_reports(self, limit=30):
        rows = self.report_list()["items"][:limit]
        return [self.report(row["id"]) for row in rows]

    def _apply(self, db, report):
        policy = self._effective(self.get(db, "policy"))
        accepted = []
        changes = report.get("strategy_changes", [])
        for change in changes:
            dimension, value = change.get("dimension"), change.get("value")
            before = policy["weights"].get(dimension, {}).get(value, 1.0)
            weight = change.get("new_weight")
            try:
                valid = (dimension in ALLOWED and value in ALLOWED[dimension]
                         and type(weight) in (int, float) and math.isfinite(weight) and .85 <= weight <= 1.15
                         and 0 < abs(weight - before) <= .050001
                         and change.get("previous_weight") == before
                         and self.clock() < instant(change["expires_at"]) <= self.clock() + timedelta(days=14, minutes=1)
                         and change.get("group_n", 0) >= 5 and change.get("control_n", 0) >= 5
                         and self.get(db, change.get("supporting_report"), "report_index") is not None
                         and len(change.get("evidence", [])) >= 1
                         and report["id"] not in policy.get("rolled_back_reports", []))
            except (KeyError, ValueError, TypeError):
                valid = False
            change["applied"] = False
            if valid and len(accepted) < 2:
                accepted.append(copy.deepcopy(change))
        if not accepted:
            return
        revision = uuid.uuid4().hex
        prior = {key: copy.deepcopy(policy[key]) for key in ("revision", "report_id", "entries", "weights")}
        policy.setdefault("history", []).append({"revision": revision, "report_id": report["id"], "previous": prior})
        for change in accepted:
            policy["entries"] = [entry for entry in policy["entries"]
                                 if (entry["dimension"], entry["value"]) != (change["dimension"], change["value"])]
            policy["entries"].append({**change, "report_id": report["id"]})
            for original in changes:
                if original["dimension"] == change["dimension"] and original["value"] == change["value"]:
                    original.update(applied=True, active=True, revision=revision)
        policy.update(revision=revision, report_id=report["id"])
        self.put(db, "policy", self._effective(policy))

    def rollback(self, revision):
        if not isinstance(revision, str) or not re.fullmatch(r"[a-f0-9]{32}", revision):
            raise ValueError("策略版本无效")
        with self.transaction() as db:
            policy = self.get(db, "policy")
            if policy["revision"] != revision or not policy.get("history"):
                raise RuntimeError("策略已变化，请刷新报告后重试")
            current = policy["history"][-1]
            if current["revision"] != revision:
                raise RuntimeError("该调整已撤回")
            blocked = list(dict.fromkeys(policy.get("rolled_back_reports", []) + [current["report_id"]]))
            prior = copy.deepcopy(current["previous"])
            prior.update(revision=uuid.uuid4().hex, history=copy.deepcopy(policy["history"][:-1]), rolled_back_reports=blocked)
            if prior["history"]:
                prior["history"][-1]["revision"] = prior["revision"]
            # A rollback is an explicit owner preference; do not reapply this report.
            self.put(db, "policy", self._effective(prior))
        return self.status()

    def finish(self, ident, report, state="ready", message="复盘已完成"):
        from analytics_report import save_report, markdown_report
        # Validate/render before any authoritative transaction is committed.
        markdown_report(report)
        json.dumps(report, ensure_ascii=False, allow_nan=False)
        if state not in {"ready", "failed", "blocked"}:
            raise ValueError("复盘完成状态无效")
        with self.transaction() as db:
            job = self.get(db, ident, "jobs")
            if not job or job["state"] not in ACTIVE or job["report_id"] != report["id"]:
                raise RuntimeError("复盘任务已改变")
            if state == "ready":
                self._apply(db, report)
            self.put(db, report["id"], report, "report_data")
            row = {key: report.get(key) for key in ("id", "created_at", "title", "period", "status", "summary")}
            row["post_count"] = len(report.get("posts", []))
            self.put(db, report["id"], row, "report_index")
            self.put(db, "latest_report", report["id"])
            job.update(state=state, phase="report", message=message, updated_at=self.clock().isoformat())
            self.put(db, ident, job, "jobs")
            settings = self.get(db, "settings")
            delay = timedelta(minutes=30) if state == "failed" and job.get("attempt", 1) < 3 else timedelta(days=settings["interval_days"])
            settings["next_run_at"] = (self.clock() + delay).isoformat()
            self.put(db, "settings", settings)
        try:
            save_report(self.reports, report, repair_exports=True)
        except (OSError, ValueError):
            pass  # JSON/Markdown are recreatable exports; SQLite already committed the complete report.
        return report

    def fail(self, ident, message, *, blocked=False):
        job = self.job(ident)
        if job["state"] not in ACTIVE:
            return
        with self.transaction() as db:
            settings = self.get(db, "settings")
        stamp = self.clock()
        report = {"version": 1, "id": job["report_id"], "created_at": stamp.isoformat(),
                  "title": "X 发布效果复盘 · " + stamp.strftime("%m月%d日"),
                  "account": {"handle": settings.get("account_handle") or "未核实"},
                  "period": {"start": (stamp-timedelta(days=28)).isoformat(), "end": stamp.isoformat()},
                  "trigger": job["source"], "status": "blocked" if blocked else "failed",
                  "summary": message, "coverage": {"observed_posts": 0, "unavailable": [], "notes": [message]},
                  "metrics": [], "highlights": [], "rankings": [], "hypotheses": [], "strategy_changes": [],
                  "validation": [], "sources": [], "limitations": [message, "本次没有采集到可用数据，未调整选题策略。"],
                  "comparisons": [], "posts": [], "privacy": "local_only"}
        return self.finish(ident, report, "blocked" if blocked else "failed", message)

    def recover(self):
        with self.transaction() as db:
            job = self._latest(db)
        if not job or job["state"] not in ACTIVE:
            return
        age = self.clock() - instant(job["updated_at"])
        if age > timedelta(seconds=120) and (not self.liveness(job.get("worker_pid")) or age > timedelta(minutes=30)):
            self.fail(job["id"], "上次复盘中断，已保留报告和采集工作区。点击重试继续。")

    def tick(self):
        self.recover()
        return self.start("scheduled")

    def start_scheduler(self):
        if self.thread and self.thread.is_alive():
            return
        def loop():
            while not self.stop.is_set():
                try:
                    self.tick()
                except Exception:
                    # Persisted due time remains untouched; retry after the service recovers.
                    pass
                self.stop.wait(30)
        self.thread = threading.Thread(target=loop, name="x-picks-analytics-schedule", daemon=True)
        self.thread.start()

    def close(self):
        self.stop.set()
        if self.thread:
            self.thread.join(timeout=2)


def selection_context(root=DEFAULT_ROOT, *, at=None):
    """Only bounded aggregate preferences leave the analytics store, never post data."""
    if not (Path(root) / "analytics.sqlite3").is_file():
        return {"version": 1, "weights": {}, "entries": []}
    service = Analytics(root, clock=(lambda: at) if at else now)
    policy = service.policy()
    entries = [{key: row[key] for key in ("dimension", "value", "new_weight", "expires_at")}
               for row in policy["entries"]]
    return {"version": 1, "revision": policy["revision"], "weights": policy["weights"], "entries": entries}


def priority_delta(item, context, *, at=None):
    """Small tie-breaking preference after all quality gates, separate from score."""
    at = at or now()
    changes = []
    for entry in (context or {}).get("entries", []):
        try:
            dimension, value, weight = entry["dimension"], entry["value"], entry["new_weight"]
            if (dimension not in ALLOWED or value not in ALLOWED[dimension]
                    or type(weight) not in (int, float) or not .85 <= weight <= 1.15
                    or instant(entry["expires_at"]) <= at):
                continue
            media = item.get("media") or {}
            actual = item.get("scope") if dimension == "scope" else media.get("type", media.get("kind", "text"))
            if dimension == "scope" and value == "art" and item.get("generation_prompt"):
                actual = "art"
            if value == actual:
                changes.append((weight - 1) * 20)
        except (TypeError, KeyError, ValueError):
            continue
    return round(max(-3, min(3, sum(changes))), 3)
