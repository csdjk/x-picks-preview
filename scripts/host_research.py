"""Acquire a fixed, read-only X evidence snapshot before sandboxed research."""
import json
import os
import re
import subprocess
import time
from pathlib import Path
from datetime import datetime
from merge_selection import save
from batch import BEIJING

PROJECT = Path(__file__).resolve().parents[1]
CHANNELS = ("艺术", "AI", "游戏")
OWNER = "x-picks-research/v1"


def load(path):
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return None


def bootstrap_block(progress):
    if not isinstance(progress, dict):
        return False
    blocked = progress.get("blocked")
    if not isinstance(blocked, dict) or progress.get("space_id") or blocked.get("space_id"):
        return False
    reason = str(blocked.get("reason") or blocked.get("message") or "").lower()
    return ("ego" in reason and ("bootstrap" in reason or "宿主" in reason)
            and ("connect" in reason or "连接" in reason)
            and blocked.get("kind") in {"permission", "browser_connection", "browser_unavailable"})


def validate_evidence(value, job_id):
    if not isinstance(value, dict) or value.get("version") != 1 or value.get("owner") != OWNER or value.get("job_id") != job_id or value.get("state") != "ready":
        raise ValueError("未取得完整的 X 频道观察记录")
    channels = value.get("channels")
    if not isinstance(channels, list) or not all(isinstance(c, dict) for c in channels) or [c.get("name") for c in channels] != list(CHANNELS):
        raise ValueError("X 频道观察范围不完整")
    for channel in channels:
        posts = channel.get("posts")
        if channel.get("status") != "observed" or channel.get("url") != "https://x.com/home" or not isinstance(posts, list) or not 1 <= len(posts) <= 30:
            raise ValueError("X 频道没有可核实的观察记录")
        seen = set()
        for item in posts:
            if not isinstance(item, dict):
                raise ValueError("X 原帖观察记录不是对象")
            source = re.fullmatch(r"https://x\.com/[A-Za-z0-9_]{1,15}/status/(\d{10,25})", str(item.get("source_url", "")))
            if not source or item.get("source_id") != source.group(1) or source.group(1) in seen or item.get("channel") != channel["name"] or item.get("original_media_verified") is not False:
                raise ValueError("X 原帖观察证据格式不一致")
            seen.add(source.group(1))
    return value


def acquire_host_evidence(job, work):
    """Execute only the trusted host collector, never code supplied by the agent."""
    from draft_bridge import ego_browser
    job = Path(job).resolve()
    work = Path(work).resolve()
    ident = job.name
    if not re.fullmatch(r"[a-f0-9]{32}", ident) or work != job / "work":
        raise ValueError("选题研究目录不匹配")
    progress_file = work / "progress.json"
    progress = load(progress_file) or {}
    if not isinstance(progress, dict):
        progress = {}
    blocked = progress.get("blocked")
    # Older research agents stored an ordinary progress explanation as text.
    if isinstance(blocked, dict) and blocked.get("kind") in {"auth", "captcha", "permission", "user_control"} and not bootstrap_block(progress):
        raise RuntimeError("原研究任务仍有人工登录、验证或权限事项，请先处理原空间；未创建新空间")
    # The host file and launcher are outside the Codex writable work directory.
    launcher = job / "host-channel-launcher.mjs"
    launcher.write_text(
        "const {collectResearchChannels}=await import(" + json.dumps((PROJECT / "scripts/research_channels.mjs").as_uri()) + ");\n"
        "const result=await collectResearchChannels(" + json.dumps(str(job)) + "," + json.dumps(ident) + ");\n"
        "console.log(JSON.stringify({state:result.state,space_id:result.space_id,channels:result.channels.map(c=>({name:c.name,count:c.posts.length}))}));\n",
        encoding="utf-8")
    log = job / "host-channel.log"
    try:
        with log.open("ab") as output:
            result = subprocess.run([str(ego_browser()), "nodejs", "-e", "await import('" + launcher.as_uri() + "')"],
                                    cwd=PROJECT, stdin=subprocess.DEVNULL, stdout=output, stderr=subprocess.STDOUT,
                                    timeout=240, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    except subprocess.TimeoutExpired:
        raise RuntimeError("Ego 频道读取超时，已保留原研究空间和进度，请重试") from None
    if result.returncode:
        record = load(job / "host-space.json") or {}
        value = load(job / "host-observations.json") or {}
        if record.get("state") == "blocked" or value.get("state") == "blocked":
            raise RuntimeError("Ego 原研究空间需要你处理登录、验证或页面，恢复控制后再重试")
        if record.get("state") == "closing":
            raise RuntimeError("X 频道数据已保存，原研究空间关闭尚待核对，请重试")
        raise RuntimeError("Ego 宿主连接或频道读取未完成，请确认浏览器已启动后重试（host-channel.log）")
    evidence = validate_evidence(load(job / "host-observations.json"), ident)
    space = load(job / "host-space.json") or {}
    if space.get("owner") != OWNER or space.get("job_id") != ident or space.get("state") != "closed" or space.get("space_id") != evidence.get("space_id"):
        raise RuntimeError("X 频道已读取，但原研究空间尚未确认关闭")
    save(work / "host-observations.json", evidence)
    # A previous sandbox bootstrap failure occurred before any browser Space
    # existed. Clear just that stale blocker after the real host succeeds.
    if bootstrap_block(progress):
        save(job / ("bootstrap-block-" + str(time.time_ns()) + ".json"), progress)
        progress.update(blocked=None, space_id=None, stage="host_channels_ready",
                        host_observed_at=evidence["observed_at"])
        save(progress_file, progress)
    return evidence
