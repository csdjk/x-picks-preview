"""Merge same-day selection fragments into a local selection file without rebuilding media."""

import argparse
import hashlib
import json
import os
import re
import sys
import tempfile
from contextlib import contextmanager, nullcontext
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

from batch import DAILY_TARGET

BEIJING = timezone(timedelta(hours=8))
EVENT = re.compile(r"[a-z0-9][a-z0-9._-]{0,139}")


def valid_event(value):
    if not isinstance(value, str) or not EVENT.fullmatch(value):
        raise ValueError(f"无效的 event：{value!r}")
    return value


def read_document(path, *, baseline=False):
    raw = path.read_bytes()
    data = json.loads(raw.decode("utf-8-sig"))
    if not isinstance(data, dict) or not isinstance(data.get("date"), str) or not isinstance(data.get("items"), list):
        raise ValueError(f"{path.name} 须包含 date 和 items 列表")
    day = date.fromisoformat(data["date"])
    if data["date"] != day.isoformat():
        raise ValueError(f"{path.name} 的日期请使用 YYYY-MM-DD")
    stamp = None
    if "updated_at" in data or baseline:
        if not isinstance(data.get("updated_at"), str):
            raise ValueError(f"{path.name} 缺少 updated_at")
        stamp = datetime.fromisoformat(data["updated_at"])
        if stamp.utcoffset() is None or stamp.astimezone(BEIJING).date() != day:
            raise ValueError(f"{path.name} 的 updated_at 须与北京时间当天一致")
    for item in data["items"]:
        if not isinstance(item, dict):
            raise ValueError(f"{path.name} 含非对象稿件")
        valid_event(item.get("event"))
        if not all(isinstance(item.get(k), str) and item[k].strip() for k in ("title", "text")):
            raise ValueError(f"{item['event']} 缺少 title 或 text")
    return data, raw, stamp


def exclusions(paths, extra):
    values = set(map(valid_event, extra))
    for path in paths:
        data = json.loads(path.read_text("utf-8-sig"))
        if not isinstance(data, list):
            raise ValueError(f"{path.name} 须为 event 字符串的 JSON 数组")
        values.update(map(valid_event, data))
    return values


@contextmanager
def output_lock(path):
    # Stable per-output lock. The OS releases it even if the merging process exits early.
    key = hashlib.sha256(os.path.normcase(str(path.resolve())).encode("utf-8")).hexdigest()
    lock_path = Path(tempfile.gettempdir()) / f"x-picks-selection-{key}.lock"
    with lock_path.open("a+b") as lock:
        if os.name == "nt":
            import msvcrt
            if lock.seek(0, os.SEEK_END) == 0:
                lock.write(b"0")
                lock.flush()
            lock.seek(0)
            msvcrt.locking(lock.fileno(), msvcrt.LK_LOCK, 1)
        else:
            import fcntl
            fcntl.flock(lock, fcntl.LOCK_EX)
        yield


def save(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    temp = tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", newline="\n",
                                       dir=path.parent, prefix=f".{path.name}.", delete=False)
    try:
        with temp:
            json.dump(data, temp, ensure_ascii=False, indent=2)
            temp.write("\n")
            temp.flush()
            os.fsync(temp.fileno())
        os.replace(temp.name, path)
    finally:
        Path(temp.name).unlink(missing_ok=True)


def merge(args):
    source = args.selection.resolve()
    output = (args.output or source).resolve()
    target = args.target
    if not 0 <= target <= DAILY_TARGET:
        raise ValueError(f"目标数量须在 0 至 {DAILY_TARGET} 之间")
    if any(path.resolve() == output for path in [*args.fragments, *args.exclude_file]):
        raise ValueError("输出路径与补充或排除文件重叠")

    with nullcontext() if args.dry_run else output_lock(output):
        base, original, first_stamp = read_document(source, baseline=True)
        banned = exclusions(args.exclude_file, args.exclude_event)
        stamps = [first_stamp]
        known = set()
        selected = []
        excluded = []
        added = []
        duplicates = 0
        baseline = base["items"]

        def accept(items, supplement=False):
            nonlocal duplicates
            for item in items:
                event = item["event"]
                if event in known:
                    duplicates += 1
                    continue
                known.add(event)
                if event in banned:
                    excluded.append(event)
                elif not supplement or len(selected) < target:
                    selected.append(item)
                    if supplement:
                        added.append(event)

        accept(baseline)
        if len(selected) > target:
            raise ValueError(f"原清单保留项 {len(selected)} 条超过目标 {target}，请显式排除要移出的 event")
        for fragment in args.fragments:
            data, _, stamp = read_document(fragment)
            if data["date"] != base["date"]:
                raise ValueError(f"{fragment.name} 日期与主清单不一致")
            if stamp:
                stamps.append(stamp)
            accept(data["items"], supplement=True)
        changed = selected != baseline
        if changed:
            now = datetime.now(BEIJING)
            if now.date().isoformat() == base["date"]:
                stamps.append(now)
            base["updated_at"] = max(stamps).astimezone(BEIJING).isoformat()
            base["items"] = selected
        written = False
        if not args.dry_run and (changed or output != source):
            if source.read_bytes() != original:
                raise ValueError("主清单在读取后有更新，请基于新版本重试")
            if output == source or not output.exists() or json.loads(output.read_text("utf-8-sig")) != base:
                save(output, base)
                written = True
        return {"date": base["date"], "target": target, "existing": len(baseline), "added": len(added),
                "added_events": added, "excluded_events": excluded, "duplicates": duplicates,
                "total": len(selected), "shortfall": target - len(selected), "updated_at": base["updated_at"],
                "written": written, "dry_run": args.dry_run, "output": str(output)}


def main():
    parser = argparse.ArgumentParser(description="按稳定 event 合并同日选题；已有稿优先，补稿按输入顺序择取。")
    parser.add_argument("selection", type=Path, help="原有 selection JSON")
    parser.add_argument("fragments", nargs="*", type=Path, help="同日片段，需有 date 与 items，可含 updated_at")
    parser.add_argument("--target", type=int, default=DAILY_TARGET)
    parser.add_argument("--exclude-file", "--exclude", action="append", default=[], type=Path,
                        help="排除 event 的 JSON 字符串数组，可重复使用")
    parser.add_argument("--exclude-event", action="append", default=[], help="排除单个 event，可重复使用")
    parser.add_argument("--output", type=Path, help="另写到新路径；默认更新原清单")
    parser.add_argument("--dry-run", action="store_true", help="仅回显合并结果")
    try:
        print(json.dumps(merge(parser.parse_args()), ensure_ascii=False))
    except (OSError, ValueError) as error:
        parser.exit(1, f"清单合并失败：{error}\n")


if __name__ == "__main__":
    main()
