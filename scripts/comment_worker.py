"""Durable background comment collection and approved-only serial execution."""
from __future__ import annotations

import argparse
import re
from collections import Counter
import json
import os
import subprocess
import sys
import time
from pathlib import Path

from comments_service import Comments, PROJECT, ID, DRAFT_BATCH_MAX, atomic_json, console_python


def browser_step(request, method, *, timeout=240):
    from draft_bridge import ego_browser
    folder = Path(request["output_dir"])
    folder.mkdir(parents=True, exist_ok=True)
    request_file = folder / (method + "-request.json")
    result_file = folder / (method + "-result.json")
    atomic_json(request_file, request)
    result_file.unlink(missing_ok=True)
    launcher = folder / (method + "-launcher.mjs")
    launcher.write_text(
        "import fs from 'node:fs/promises';\n"
        + "const request=JSON.parse(await fs.readFile(" + json.dumps(str(request_file)) + ",'utf8'));\n"
        + "const output=" + json.dumps(str(result_file)) + ";\n"
        + "try { const mod=await import(" + json.dumps((PROJECT / "scripts/comment_browser.mjs").as_uri()) + "); "
        + "const result=await mod[" + json.dumps(method) + "](request); "
        + "await fs.writeFile(output,JSON.stringify({ok:true,result})); }\n"
        + "catch(error){ await fs.writeFile(output,JSON.stringify({ok:false,code:error?.code||'COMMENT_FAILED',"
        + "message:String(error?.message||'评论任务未完成').slice(0,600)})); throw error; }\n", encoding="utf-8")
    with (folder / (method + ".log")).open("a", encoding="utf-8") as log:
        process = subprocess.run([str(ego_browser()), "nodejs", "-e", "await import('" + launcher.as_uri() + "')"],
                                 cwd=PROJECT, stdout=log, stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL,
                                 timeout=timeout, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    if not result_file.is_file() or result_file.stat().st_size > 30 * 1024 * 1024:
        raise RuntimeError("浏览器未返回可核实的评论结果")
    value = json.loads(result_file.read_text(encoding="utf-8"))
    if not value.get("ok"):
        error = RuntimeError(value.get("message", "评论任务未完成"))
        error.code = value.get("code", "COMMENT_FAILED")
        raise error
    if process.returncode:
        raise RuntimeError("浏览器任务未正常结束，工作区已保留")
    return value.get("result") or {}


def blocked(error):
    code = getattr(error, "code", "")
    return any(word in code for word in ("AUTH", "LOGIN", "ACCOUNT", "PROFILE", "USER_ACTION", "USER_OWNED", "HANDOFF"))


def collect(service, ident, *, browser=browser_step, drafter=None, preferences_loader=None):
    task = service.claim_collection(ident)
    if not task:
        return
    directory = service.root / "collections" / ident
    request = {"job_id": ident, "workspace_owner_id": ident, "private_root": str(service.root),
               "output_dir": str(directory), "workspace_file": str(directory / "browser-state.json"),
               "platforms": ["x"], "limit_per_platform": task.get("limit", 12),
               "channels": ["游戏开发", "AI", "艺术"], "action": "collect",
               "expected_accounts": service.status()["accounts"],
               "resume_user_confirmed": task.get("resume_user_confirmed", False),
               "excluded_sources": service.existing_sources()}
    def close_collection():
        try:
            outcome = browser({**request, "reason": "collection_complete"}, "finishCommentSpace", timeout=60)
        except Exception:
            outcome = {"closed": False, "reason": "工作区关闭暂未确认"}
        service.finish_collection_workspace(ident, closed=outcome.get("closed") is True,
                                            reason=outcome.get("reason") or "")
    if task.get("cleanup_only"):
        # A retry of a completed collection is cleanup-only. Never open a new
        # Space or read new posts while an old Space needs attention.
        close_collection()
        return
    raw = None
    try:
        raw = browser(request, "collectComments", timeout=600)
        raw["posts"] = [p for p in raw.get("posts", []) if p.get("platform") == "x"]
        raw["accounts"] = {p:a for p,a in raw.get("accounts", {}).items() if p == "x"}
        atomic_json(directory / "collection.json", raw)
        service.collection_phase(ident, "draft", "正在读原帖、筛选并准备评论…")
        if drafter is None:
            from comment_drafts import draft_comments
            drafter = draft_comments
        if preferences_loader is None:
            from comment_preferences import load_preferences
            preferences_loader = load_preferences
        loaded = preferences_loader(root=service.root, workspace=PROJECT.parent, at=service.clock())
        if loaded.get("preferences") is None:
            raise RuntimeError("用户反馈规则暂不可用，已有草稿已保留")
        # Read-only source snapshot, bounded model batches, immediately durable
        # drafts. A failed later batch must not erase earlier successes.
        posts = raw["posts"][:request["limit_per_platform"]]
        authors, draft_keys = Counter(), set()
        collected = []
        for offset in range(0, len(posts), DRAFT_BATCH_MAX):
            remaining = service.collection_capacity(ident)
            if not remaining:
                break
            part = {**raw, "posts": posts[offset:offset + DRAFT_BATCH_MAX],
                    "maximum_drafts": min(DRAFT_BATCH_MAX, remaining)}
            result = drafter(part, output_dir=directory / "drafts", preferences=loaded["preferences"],
                             existing_sources=service.existing_sources())
            if result.get("status") in {"failed", "unavailable", "error"}:
                raise RuntimeError("评论草稿暂未生成，请稍后刷新")
            result["accounts"] = raw.get("accounts", {})
            result["coverage"] = result.get("coverage") or raw.get("coverage", [])
            result["warnings"] = list(result.get("warnings") or [])
            valid = []
            rejected = Counter()
            for item in result.get("items", []):
                author = str(item.get("author_handle") or item.get("author") or "").casefold()
                key = re.sub(r"[\W_]+", "", item.get("draft", "")).casefold()
                if key in draft_keys:
                    rejected["duplicate_draft"] += 1
                    continue
                if author and authors[author] >= 2:
                    rejected["author_concentration"] += 1
                    continue
                valid.append(item)
                if author:
                    authors[author] += 1
                draft_keys.add(key)
            result["items"] = valid
            if rejected:
                stats = result.setdefault("stats", {})
                prior = Counter(stats.get("rejected", {}))
                prior.update(rejected)
                stats["rejected"] = dict(prior)
                stats["drafted"] = len(valid)
            atomic_json(directory / f"drafts-{offset // DRAFT_BATCH_MAX + 1:02d}.json", result)
            service.import_drafts(result, collection_id=ident, more=True)
            collected.extend(valid)
        task_status = service.collection(ident)
        result = {"version": 1, "status": "ready" if collected else "empty",
                  "items": collected, "accounts": raw.get("accounts", {}),
                  "warnings": list(raw.get("warnings") or []) + list(loaded.get("warnings") or []),
                  "coverage": raw.get("coverage", []), "stats": task_status.get("stats", {})}
        atomic_json(directory / "drafts.json", result)
        service.import_drafts({**result, "items": [], "stats": {}}, collection_id=ident, workspace_pending=True)
        if raw.get("needs_user_action") or raw.get("blocked_platforms"):
            service.finish_collection_workspace(ident, closed=False, account_blocked=True,
                                                reason="账号仍需用户处理，已保留原工作区")
        else:
            close_collection()
    except Exception as error:
        atomic_json(directory / "failure.json", {"code": getattr(error, "code", ""),
                    "message": str(error)[:600], "at": service.clock().isoformat()})
        service.collection_failed(ident, "平台登录或账号需要处理，已保留工作区，请完成后刷新" if blocked(error)
                                  else "本次采集或草稿生成未完成，已保留记录，点击刷新可重试", blocked(error))
        if raw is not None and not blocked(error) and not raw.get("needs_user_action") and not raw.get("blocked_platforms"):
            try:
                outcome = browser({**request, "reason": "cancelled"}, "finishCommentSpace", timeout=60)
                with service.transaction() as db:
                    current = service.get(db, ident, "collections")
                    current["workspace_closed"] = outcome.get("closed") is True
                    service.put(db, ident, current, "collections")
            except Exception:
                pass  # Original failure and native ownership record remain recoverable.


def queue(service, ident, *, browser=browser_step, wait=time.sleep):
    runner = service.claim_runner(ident)
    if not runner:
        return
    workspace = runner["workspace"]
    last_request = None
    keep_space = False
    workspace_closed = False
    try:
        while True:
            next_step = service.next_job(ident)
            if next_step.get("stop"):
                break
            if next_step.get("wait"):
                wait(next_step["wait"])
                continue
            job = next_step["job"]
            request = {"job_id": job["id"], "workspace_owner_id": workspace["owner"],
                       "private_root": str(service.root), "output_dir": str(service.root / "jobs" / job["id"]),
                       "workspace_file": workspace["file"], "action": next_step["action"],
                       "approval": job["approval"], "submission_marker": job["submission_marker"],
                       "resume_user_confirmed": bool(job.get("resume_user_confirmed")),
                       "authorize_submission": {"python": console_python(),
                           "script": str(PROJECT / "scripts/comment_control.py"), "root": str(service.root),
                           "job_id": job["id"], "token": job["token"]}}
            last_request = request
            try:
                result = browser(request, "executeComment", timeout=240)
            except Exception as error:
                atomic_json(Path(request["output_dir"]) / "failure.json",
                            {"code": getattr(error, "code", ""), "message": str(error)[:600],
                             "at": service.clock().isoformat()})
                result = {"state": "blocked" if blocked(error) else "failed",
                          "message": "平台登录或账号需要处理" if blocked(error) else "本次评论未完成，请检查原帖"}
            service.finish_job(job["id"], result)
            with service.transaction() as db:
                completed = service.get(db, job["id"], "jobs")
            if completed["state"] in {"uncertain", "failed"} or result.get("state") == "blocked":
                keep_space = completed["state"] == "uncertain" or result.get("state") == "blocked" or bool(result.get("needs_user_action"))
                break
        if last_request and not keep_space:
            outcome = browser({**last_request, "reason": "completed"}, "finishCommentSpace", timeout=60)
            workspace_closed = outcome.get("closed") is True
        elif not last_request:
            # No native Space was opened by this worker.
            workspace_closed = False
    finally:
        service.finish_runner(ident, workspace_closed=workspace_closed)
        # Pick up an approval that arrived while the old Space was being closed.
        service.kick()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--root", type=Path, required=True)
    parser.add_argument("--kind", choices=("collect", "queue"), required=True)
    parser.add_argument("--job", required=True)
    args = parser.parse_args()
    if not ID.fullmatch(args.job):
        parser.error("评论任务无效")
    service = Comments(args.root)
    (collect if args.kind == "collect" else queue)(service, args.job)


if __name__ == "__main__":
    main()
