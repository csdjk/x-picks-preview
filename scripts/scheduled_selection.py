"""Submit one idempotent Beijing 06/12/18 selection to the local worker."""
import argparse
import json
import os
import subprocess
import sys
import time
from datetime import datetime, timedelta
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen

from batch import BEIJING, timestamp
from generation_schedule import checked_slot, current_slot, next_slot

PROJECT = Path(__file__).resolve().parents[1]
EARLY_WINDOW = 300
STATES = {"idle", "queued", "running", "ready", "failed"}
TERMINAL = {"ready", "failed"}


def intended_slot(now=None, explicit=None):
    """A scheduler wake up to five minutes early belongs to the upcoming slot."""
    now = (now or datetime.now(BEIJING)).astimezone(BEIJING)
    if explicit is not None:
        slot = timestamp(explicit).astimezone(BEIJING)
        delay = max(0.0, (slot-now).total_seconds())
        if delay > EARLY_WINDOW:
            raise ValueError("指定批次尚未到时间；最多允许提前五分钟等待")
        checked_slot(slot.isoformat(), max(now, slot))
    else:
        upcoming = next_slot(now)
        slot = upcoming if (upcoming-now).total_seconds() <= EARLY_WINDOW else timestamp(current_slot(now))
        delay = max(0.0, (slot-now).total_seconds())
    return slot.isoformat(), delay


def request_json(base, path, payload=None, timeout=15):
    headers = {"Origin": base}
    data = None
    if payload is not None:
        headers.update({"Content-Type": "application/json", "X-X-Picks-Action": "regenerate"})
        data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    request = Request(base+path, data=data, headers=headers)
    try:
        with urlopen(request, timeout=timeout) as response:
            if response.url != request.full_url:
                raise RuntimeError("本机服务出现意外重定向")
            raw = response.read(2*1024*1024+1)
            if len(raw) > 2*1024*1024:
                raise RuntimeError("本机响应过大")
            return json.loads(raw.decode("utf-8"))
    except HTTPError as error:
        try:
            message = json.loads(error.read(4096).decode("utf-8")).get("message")
        except (ValueError, AttributeError):
            message = None
        raise RuntimeError(message or f"本机请求失败：HTTP {error.code}") from error


def ensure_service(port, request=request_json, spawn=subprocess.Popen, sleep=time.sleep, clock=time.monotonic):
    base = f"http://127.0.0.1:{port}"
    try:
        state = request(base, "/api/regenerate")
    except (URLError, ConnectionError, TimeoutError):
        logs = PROJECT.parent / "Temp/x-picks-regeneration"
        logs.mkdir(parents=True, exist_ok=True)
        interpreter = Path(sys.executable)
        if os.name == "nt" and interpreter.with_name("pythonw.exe").is_file():
            interpreter = interpreter.with_name("pythonw.exe")
        kwargs = dict(cwd=PROJECT, stdin=subprocess.DEVNULL, close_fds=True)
        if os.name == "nt":
            kwargs["creationflags"] = subprocess.DETACHED_PROCESS | subprocess.CREATE_NEW_PROCESS_GROUP
        else:
            kwargs["start_new_session"] = True
        with (logs / "service.log").open("ab") as log:
            process = spawn([str(interpreter), "-B", str(PROJECT/"scripts/preview.py"), "--port", str(port)],
                            stdout=log, stderr=log, **kwargs)
        deadline = clock() + 30
        while True:
            try:
                state = request(base, "/api/regenerate")
                break
            except (URLError, ConnectionError, TimeoutError):
                if process.poll() is not None or clock() >= deadline:
                    raise RuntimeError("本机选题服务未能启动，请查看 Temp/x-picks-regeneration/service.log")
                sleep(0.5)
    if not isinstance(state, dict) or state.get("state") not in STATES:
        raise RuntimeError("端口上的响应不是选题服务")
    # Do not kill or replace an unrelated/older running service.
    history = request(base, "/api/selection/history")
    if not isinstance(history, dict) or history.get("version") != 1 or history.get("retention_days") != 5:
        raise RuntimeError("本机选题服务版本不支持三时段任务，请先更新服务")
    return base


def wait_for_slot(slot, *, now=lambda: datetime.now(BEIJING), sleep=time.sleep, clock=time.monotonic):
    target = timestamp(slot)
    deadline = clock() + EARLY_WINDOW + 5
    while True:
        remaining = (target-now()).total_seconds()
        if remaining <= 0:
            return
        if remaining > EARLY_WINDOW or clock() >= deadline:
            raise RuntimeError("等待定时时段超时或系统时间发生异常变化")
        sleep(min(1.0, remaining))


def wait_for_result(base, accepted, seconds, *, request=request_json, sleep=time.sleep, clock=time.monotonic):
    if seconds <= 0 or accepted.get("state") in TERMINAL:
        return accepted
    deadline = clock() + seconds
    last = accepted
    while clock() < deadline:
        status = request(base, "/api/regenerate")
        if status.get("job_id") == accepted.get("job_id"):
            last = status
            if status.get("state") in TERMINAL:
                return status
        # A different active job may have priority; never report its result as ours.
        sleep(min(2.0, max(0.0, deadline-clock())))
    return {**last, "wait_timed_out": True,
            "message": "本次任务已提交，等待窗口结束；请在选题历史查看最新状态。"}


def run(args, *, now=lambda: datetime.now(BEIJING), ensure=ensure_service, request=request_json,
        wait_slot=wait_for_slot, wait_result=wait_for_result):
    slot, delay = intended_slot(now(), args.slot)
    plan = {"source": "scheduled", "slot": slot, "early_wait_seconds": delay,
            "service": f"http://127.0.0.1:{args.port}", "target": 50}
    if args.dry_run:
        return {**plan, "dry_run": True}
    wait_slot(slot)
    base = ensure(args.port)
    latest = request(base, "/data/latest.json")
    edition = latest.get("updated_at")
    if not isinstance(edition, str):
        raise RuntimeError("无法核实当前选题版本")
    timestamp(edition)
    accepted = request(base, "/api/regenerate", {"edition": edition, "source": "scheduled", "slot": slot})
    if not isinstance(accepted, dict) or accepted.get("state") not in STATES or not accepted.get("job_id"):
        raise RuntimeError("定时任务没有返回可核验的任务记录")
    return wait_result(base, accepted, args.wait)


def main(argv=None):
    parser = argparse.ArgumentParser(description="为最近应执行的北京时间 06/12/18 时段提交选题，重复调用复用同一任务。")
    parser.add_argument("--slot", help="显式北京时间时段，例如 2026-12-10T12:00:00+08:00")
    parser.add_argument("--port", type=int, default=18741)
    parser.add_argument("--dry-run", action="store_true", help="只显示时段计划，不启动服务或生成任务")
    parser.add_argument("--wait", type=float, default=0, metavar="SECONDS", help="提交后最多等待0～1800秒，默认立即返回")
    args = parser.parse_args(argv)
    if not 1 <= args.port <= 65535 or not 0 <= args.wait <= 1800:
        parser.error("端口须为1～65535，等待时间须为0～1800秒")
    try:
        result = run(args)
        print(json.dumps(result, ensure_ascii=False))
        return 1 if result.get("state") == "failed" else 0
    except (OSError, ValueError, RuntimeError) as error:
        print(json.dumps({"state": "failed", "message": str(error)}, ensure_ascii=False))
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
