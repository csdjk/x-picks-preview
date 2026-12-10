"""Background publication retrospective: collect, analyze, archive, then close its Space."""
from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
from pathlib import Path

from analytics_service import Analytics, PROJECT, IDENT, atomic_json, now
from analytics_model import normalize_collection, post_url
from analytics_report import build_report


def publication_posts(directory):
    """Use only confirmed owner publication URLs, never selection/source-post links."""
    result = {}
    for file in Path(directory).glob("job-*.json"):
        try:
            job = json.loads(file.read_text(encoding="utf-8"))
            receipt = job.get("platforms", {}).get("x", {})
            if receipt.get("state") != "published":
                continue
            url, author, ident = post_url(receipt.get("url"))
            entry = job.get("entry_snapshot") or {}
            raw_copy = job.get("copy", {}).get("x", "")
            copy_text = raw_copy if isinstance(raw_copy, str) else raw_copy.get("body", raw_copy.get("text", ""))
            scope = entry.get("scope", "unknown")
            if entry.get("generation_prompt"):
                scope = "art"
            result[ident] = {"id": ident, "url": url, "author": author,
                             "event_id": job.get("event"), "scope": scope,
                             "scope_source": "publication_record",
                             "media_type": (entry.get("media") or {}).get("type", "text"),
                             "text": copy_text, "published_at": None,
                             "prompt_locked": bool(entry.get("generation_prompt"))}
        except (ValueError, KeyError, TypeError, OSError):
            continue
    return list(result.values())


def browser_step(request, method="collectAnalytics", *, timeout=540):
    from draft_bridge import ego_browser
    directory = Path(request["output_dir"])
    directory.mkdir(parents=True, exist_ok=True)
    request_file = directory / (method + "-request.json")
    atomic_json(request_file, request)
    result_file = directory / (method + "-result.json")
    result_file.unlink(missing_ok=True)
    module = (PROJECT / "scripts/analytics_collect.mjs").as_uri()
    launcher = directory / (method + "-launcher.mjs")
    launcher.write_text(
        "import fs from 'node:fs/promises';\n"
        + "const request=JSON.parse(await fs.readFile(" + json.dumps(str(request_file)) + ",'utf8'));\n"
        + "const output=" + json.dumps(str(result_file)) + ";\n"
        + "try { const mod=await import(" + json.dumps(module) + "); "
        + "const result=await mod[" + json.dumps(method) + "](request); "
        + "await fs.writeFile(output,JSON.stringify({ok:true,result})); }\n"
        + "catch(error){ await fs.writeFile(output,JSON.stringify({ok:false,code:error?.code||'ANALYTICS_FAILED',"
        + "message:String(error?.message||'采集未完成').slice(0,800)})); throw error; }\n", encoding="utf-8")
    log_file = directory / (method + ".log")
    with log_file.open("a", encoding="utf-8") as log:
        process = subprocess.run([str(ego_browser()), "nodejs", "-e", "await import('" + launcher.as_uri() + "')"],
                                 cwd=PROJECT, stdout=log, stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL,
                                 timeout=timeout, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    if not result_file.is_file() or result_file.stat().st_size > 40 * 1024 * 1024:
        raise RuntimeError("浏览器未返回可验证的复盘数据")
    result = json.loads(result_file.read_text(encoding="utf-8"))
    if not result.get("ok"):
        error = RuntimeError(result.get("message", "X 数据读取未完成"))
        error.code = result.get("code", "ANALYTICS_FAILED")
        raise error
    if process.returncode:
        raise RuntimeError("浏览器采集进程未正常结束，工作区已保留")
    return result.get("result")


def run_job(service, ident, *, snapshot=None, keep_space=False, collector=browser_step):
    job = service.job(ident)
    # A duplicate launcher cannot run the same request twice.
    with service.transaction() as db:
        job = service.get(db, ident, "jobs")
        if job["state"] != "queued":
            return
        job.update(state="running", worker_pid=os.getpid(), updated_at=service.clock().isoformat(),
                   message="正在读取 X 已发布帖子的真实数据…")
        service.put(db, ident, job, "jobs")
    directory = service.root / "jobs" / ident
    directory.mkdir(parents=True, exist_ok=True)
    request = None
    try:
        known = publication_posts(PROJECT.parent / "Temp/x-picks-publications")
        try:
            owner = service.account({row["author"] for row in known})
        except ValueError as error:
            error.code = "ANALYTICS_ACCOUNT_MISMATCH"
            raise
        request = {"job_id": ident, "expected_handle": owner, "window_days": 28, "max_posts": 300,
                   "output_dir": str(directory), "output_file": str(directory / "collection-raw.json"),
                   "workspace_file": str(directory / "browser-state.json"), "known_posts": known,
                   "resume_user_confirmed": bool(job.get("resume_user_confirmed")), "keep_space": keep_space}
        if snapshot:
            raw = json.loads(Path(snapshot).read_text(encoding="utf-8"))
        else:
            raw = collector(request)
        collection = normalize_collection(raw, expected_handle=owner, now=service.clock())
        atomic_json(directory / "collection.json", collection)
        service.update_job(ident, phase="analyze", message="正在比较同类帖子的表现，生成复盘…")
        report = build_report(collection, job["report_id"], previous_reports=service.previous_reports(),
                              policy=service.policy(), now=service.clock(), trigger=job["source"])
        try:
            from analytics_narrative import enrich_report
            enriched = enrich_report(report, directory, timeout=180)
            if isinstance(enriched, dict):
                report = enriched
        except Exception:
            report["ai_analysis"] = {"status": "unavailable", "warning": "AI 解读未完成；真实数据和确定性分析已保留。"}
            report.setdefault("limitations", []).append("AI 解读未完成；本次报告的统计与策略判断仍可核查。")
        service.update_job(ident, phase="report", message="正在保存报告和本次策略记录…")
        if not keep_space and not snapshot:
            try:
                collector(request, "finishAnalyticsSpace", timeout=60)
                report["workspace_closed"] = True
            except Exception:
                report["workspace_closed"] = False
                report.setdefault("limitations", []).append("报告已生成；复盘工作区未能自动关闭，已保留供检查。")
        service.finish(ident, report)
    except Exception as error:
        code = getattr(error, "code", "")
        blocked = code in {"ANALYTICS_USER_ACTION_REQUIRED", "ANALYTICS_AUTH_REQUIRED",
                           "ANALYTICS_ACCOUNT_MISMATCH", "ANALYTICS_LOGIN_REQUIRED",
                           "ANALYTICS_SPACE_USER_OWNED", "ANALYTICS_PROFILE_NOT_BOUND",
                           "ANALYTICS_PROFILE_BINDING_INVALID", "ANALYTICS_PROFILE_BINDING_MISMATCH",
                           "ANALYTICS_PROFILE_UNAVAILABLE"}
        detail = str(error).replace("\n", " ")[:300]
        message = ("X 登录、验证或账号需要处理；已保留原工作区，完成后点击重试。"
                   if blocked else "本次复盘未完成，已保留工作区和失败报告，可重试。")
        # Keep diagnostics private. No token-bearing browser response enters the report.
        atomic_json(directory / "failure.json", {"code": code, "message": detail, "at": service.clock().isoformat()})
        service.fail(ident, message, blocked=blocked)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--root", type=Path, required=True)
    parser.add_argument("--job", required=True)
    parser.add_argument("--snapshot", type=Path)
    parser.add_argument("--keep-space", action="store_true")
    args = parser.parse_args()
    if not IDENT.fullmatch(args.job):
        parser.error("任务标识无效")
    run_job(Analytics(args.root), args.job, snapshot=args.snapshot, keep_space=args.keep_space)


if __name__ == "__main__":
    main()
