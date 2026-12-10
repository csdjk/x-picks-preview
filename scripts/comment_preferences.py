"""Read owner feedback for private comment discovery, retaining valid fallback rules."""
from __future__ import annotations

import copy
from contextlib import closing
import json
import math
import sqlite3
from datetime import datetime, timedelta
from pathlib import Path
from urllib.parse import urlsplit
import re

from analytics_service import atomic_json, now
from batch import EVENT
from feedback_rules import build_rules, fetch_records

PROJECT = Path(__file__).resolve().parents[1]
MAX_CACHE_BYTES = 2 * 1024 * 1024
MAX_EVENTS = 10000
SCOPES = {"game", "ai", "github", "art"}


def _timestamp(value):
    stamp = datetime.fromisoformat(value.replace("Z", "+00:00"))
    if not stamp.tzinfo:
        raise ValueError("反馈时间缺少时区")
    return stamp


def validate_rules(value, at):
    """Only accept the existing bounded feedback format; unknown extra data is dropped."""
    if not isinstance(value, dict) or value.get("window_days") != 30:
        raise ValueError("反馈缓存格式无效")
    stamp = _timestamp(value.get("as_of"))
    if stamp > at + timedelta(minutes=5):
        raise ValueError("反馈缓存时间无效")
    clean = {"as_of": stamp.isoformat(), "window_days": 30}
    for key in ("excluded", "likes"):
        rows = value.get(key)
        if (not isinstance(rows, list) or len(rows) > MAX_EVENTS
                or any(not isinstance(event, str) or not EVENT.fullmatch(event) for event in rows)):
            raise ValueError("反馈缓存事件无效")
        clean[key] = sorted(set(rows))
    rows = value.get("topic_preferences")
    if not isinstance(rows, list) or len(rows) > 1000:
        raise ValueError("反馈缓存题材无效")
    clean["topic_preferences"] = []
    for row in rows:
        if (not isinstance(row, dict) or row.get("scope") not in SCOPES
                or not isinstance(row.get("topic"), str) or not 0 < len(row["topic"]) <= 110
                or type(row.get("priority_delta")) not in (int, float)
                or not math.isfinite(row["priority_delta"]) or not -5 <= row["priority_delta"] <= 5
                or any(type(row.get(key)) is not int or row[key] < 0 for key in ("likes", "dislikes"))
                or row["likes"] + row["dislikes"] < 3):
            raise ValueError("反馈缓存权重无效")
        clean["topic_preferences"].append({key: row[key] for key in
                                           ("scope", "topic", "likes", "dislikes", "priority_delta")})
    return clean


def _read(path):
    if not path.is_file() or path.stat().st_size > MAX_CACHE_BYTES:
        return None
    value = json.loads(path.read_text(encoding="utf-8"))
    return value if isinstance(value, dict) else None


def _source(url):
    if not isinstance(url, str) or len(url) > 2048:
        return None
    try:
        parsed = urlsplit(url)
        if parsed.scheme != "https" or parsed.username or parsed.password or parsed.port:
            return None
        if parsed.hostname in {"x.com", "www.x.com", "twitter.com", "www.twitter.com"}:
            match = re.fullmatch(r"/([A-Za-z0-9_]{1,15})/status/(\d{1,25})/?", parsed.path)
            return "https://x.com/" + match[1] + "/status/" + match[2] if match else None
        if parsed.hostname in {"xiaohongshu.com", "www.xiaohongshu.com"}:
            match = re.fullmatch(r"/(?:explore|discovery/item)/([a-fA-F0-9]{24})/?", parsed.path)
            # IDs, not expiring xsec tokens, establish feedback identity.
            return "https://www.xiaohongshu.com/explore/" + match[1].lower() if match else None
    except (ValueError, TypeError):
        pass
    return None


def map_event_sources(workspace, events):
    """Read only the existing ledger; event IDs never become guessed URLs or authors."""
    events = sorted(set(events))
    if not events:
        return {}
    ledger = Path(workspace) / "发布记录.sqlite3"
    if not ledger.is_file():
        raise FileNotFoundError("没有可读取的选题账本")
    mapping = {event: set() for event in events}
    with closing(sqlite3.connect(ledger.resolve().as_uri() + "?mode=ro", uri=True, timeout=10)) as db:
        db.execute("PRAGMA query_only=ON")
        for offset in range(0, len(events), 400):
            batch = events[offset:offset + 400]
            marks = ",".join("?" for _ in batch)
            rows = db.execute(f"SELECT event,url,data FROM pick_observations WHERE event IN ({marks})", batch)
            for index, (event, url, raw) in enumerate(rows):
                if index >= 20000:
                    raise ValueError("反馈来源映射数量异常")
                candidates = [url]
                if isinstance(raw, str) and len(raw) <= 512000:
                    try:
                        value = json.loads(raw)
                    except ValueError:
                        raise ValueError("选题账本来源无法读取") from None
                    if isinstance(value, dict):
                        candidates.extend(value.get(key) for key in ("post", "views_post", "url", "source_url"))
                        work = value.get("work_match")
                        if isinstance(work, dict):
                            candidates.extend(work.get(key) for key in ("post", "work_url"))
                        sources = value.get("sources")
                        if isinstance(sources, list):
                            candidates.extend(row.get("url") for row in sources[:50] if isinstance(row, dict))
                for candidate in candidates:
                    found = _source(candidate)
                    if found:
                        mapping[event].add(found)
    return {event: sorted(values) for event, values in mapping.items()}


def _cached_mapping(value, events):
    raw = value.get("source_map") if isinstance(value, dict) else None
    if not isinstance(raw, dict):
        return {}
    result = {}
    for event in events:
        urls = raw.get(event, [])
        if isinstance(urls, list):
            result[event] = sorted({found for url in urls[:200] if (found := _source(url))})
    return result


def _cache_paths(root, workspace):
    # Explicit existing rule files only; never read browser profiles or arbitrary user folders.
    result = [root / "preferences-cache.json", workspace / "Temp" / "x-picks-feedback-rules.json"]
    regeneration = workspace / "Temp" / "x-picks-regeneration"
    if regeneration.is_dir():
        for folder in sorted(regeneration.iterdir(), key=lambda p: p.name):
            if folder.is_dir() and re.fullmatch(r"[a-f0-9]{32}", folder.name):
                result.extend((folder / "rules.json", folder / "work" / "feedback-rules.json"))
    return result[:150]


def load_preferences(*, root, workspace=PROJECT.parent, at=None):
    """Refresh private owner feedback; failures keep the latest valid exclusions.

    A successful refresh may remove a revoked/expired dislike. Failed refresh or
    ledger reads never silently reset the last verified rules/source mapping.
    """
    root, workspace = Path(root).resolve(), Path(workspace).resolve()
    if root == PROJECT or PROJECT in root.parents:
        raise ValueError("评论反馈缓存必须保存在公开项目外")
    at = at or now()
    if not isinstance(at, datetime) or not at.tzinfo:
        raise ValueError("反馈读取时间必须包含时区")
    warnings, candidates, local_cache = [], [], {}
    for path in _cache_paths(root, workspace):
        try:
            value = _read(path)
            if not value:
                continue
            rules = validate_rules(value.get("rules", value), at)
            candidates.append(rules)
            if path == root / "preferences-cache.json":
                local_cache = value
        except (OSError, ValueError, TypeError, AttributeError):
            continue
    candidates.sort(key=lambda rule: _timestamp(rule["as_of"]), reverse=True)
    refreshed = False
    try:
        rules = validate_rules(build_rules(fetch_records(workspace, at), at), at)
        refreshed = True
    except Exception:
        if candidates:
            rules = copy.deepcopy(candidates[0])
            warnings.append("本次反馈读取未完成，沿用最近有效的点踩排除与题材偏好。")
        else:
            # Do not return an empty rules dict as if owner feedback was checked.
            return {"preferences": None,
                    "warnings": ["暂时无法读取站主反馈，也没有可用缓存，本次不生成新评论草稿。"],
                    "status": "unavailable"}
    events = rules["excluded"]
    cached_mapping = _cached_mapping(local_cache, events)
    try:
        mapping = map_event_sources(workspace, events)
        # If an otherwise readable old ledger omits an event, retain its last verified source.
        for event in events:
            if not mapping.get(event) and cached_mapping.get(event):
                mapping[event] = cached_mapping[event]
        unmapped = sum(not mapping.get(event) for event in events)
        if unmapped:
            warnings.append(f"{unmapped} 个点踩主题暂缺原帖映射，已保留事件排除。")
    except (OSError, sqlite3.Error, ValueError, TypeError):
        mapping = cached_mapping
        warnings.append("本次原帖映射读取未完成，保留已核验的来源排除。")
        missing = [event for event in events if not mapping.get(event)]
        if missing:
            # Unknown blocked sources must not be reintroduced merely because the ledger is unavailable.
            return {"preferences": None, "warnings": warnings +
                    ["部分点踩主题尚无可靠来源映射，本次不生成新评论草稿。"], "status": "unavailable"}
    preferences = {
        "as_of": rules["as_of"], "window_days": rules["window_days"],
        "excluded": list(events),
        "excluded_sources": sorted({url for urls in mapping.values() for url in urls}),
        "topic_preferences": copy.deepcopy(rules["topic_preferences"]),
    }
    cache = {"version": 1, "rules": rules, "source_map": mapping,
             "preferences": preferences, "checked_at": at.isoformat(), "refreshed": refreshed}
    try:
        atomic_json(root / "preferences-cache.json", cache)
    except OSError:
        warnings.append("反馈已读取，但本次缓存未保存；现有缓存保留。")
    return {"preferences": preferences, "warnings": warnings, "status": "ready" if refreshed else "cached"}
