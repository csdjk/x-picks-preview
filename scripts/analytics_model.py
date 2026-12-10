"""Private, evidence-preserving analysis of an owner's published X posts.

No network access, browser action, model call or policy mutation occurs here.
Public views and owner impressions are separate measurements. Repeated reads of
one post never become independent samples.
"""
from __future__ import annotations

import copy
import math
import re
from datetime import datetime, timedelta, timezone
from statistics import median
from urllib.parse import parse_qsl, urlencode, urlsplit

BEIJING = timezone(timedelta(hours=8))
HANDLE = re.compile(r"[A-Za-z0-9_]{1,15}")
POST_ID = re.compile(r"[0-9]{1,25}")
SCOPES = {"game", "ai", "github", "art", "other", "unknown"}
MEDIA = {"video", "image", "text", "mixed", "unknown"}
KINDS = {"post", "quote", "reply", "unknown"}
PRECISIONS = {"exact", "rounded", "unknown"}
METRICS = (
    "views", "impressions", "likes", "replies", "reposts", "bookmarks",
    "engagements", "profile_visits", "link_clicks", "follows", "unfollows",
    "shares", "detail_expands", "hashtag_clicks", "permalink_clicks",
    "media_views", "video_views",
)
LABELS = {
    "views": "公开浏览量", "impressions": "后台曝光量", "likes": "点赞",
    "replies": "回复", "reposts": "转帖", "bookmarks": "收藏",
    "engagements": "后台互动次数", "profile_visits": "主页访问",
    "link_clicks": "链接点击", "follows": "新增关注", "unfollows": "取消关注",
    "shares": "分享", "detail_expands": "详情展开", "hashtag_clicks": "话题点击",
    "permalink_clicks": "固定链接点击", "media_views": "媒体浏览",
    "video_views": "视频播放",
}
FEATURES = {
    "scope": {"game": "游戏开发", "ai": "AI", "github": "GitHub 项目", "art": "艺术"},
    "media_type": {"video": "视频", "image": "图片", "text": "纯文字", "mixed": "混合素材"},
    "copy_length": {"short": "短文案（60 字以内）", "medium": "中等文案（61—140 字）", "long": "长文案（超过 140 字）"},
    "hook_style": {"exclamation": "首句带感叹号", "question": "首句提问", "plain": "首句陈述"},
    "time_window": {"morning": "06:00—11:59", "afternoon": "12:00—17:59", "evening": "18:00—23:59", "overnight": "00:00—05:59"},
}
MIN_AGE_HOURS = 48
MIN_GROUP = 5
POLICY_MIN = 0.85
POLICY_MAX = 1.15
POLICY_STEP = 0.05
POLICY_DAYS = 14


def require(condition, message):
    if not condition:
        raise ValueError(message)


def stamp(value, *, nullable=False):
    if value is None and nullable:
        return None
    if isinstance(value, str):
        try:
            value = datetime.fromisoformat(value.replace("Z", "+00:00"))
        except ValueError:
            raise ValueError("分析时间须为带时区的 ISO 时间") from None
    require(isinstance(value, datetime) and value.tzinfo is not None, "分析时间须包含时区")
    return value.astimezone(BEIJING)


def period_bounds(value, now):
    require(isinstance(value, dict), "缺少分析区间")
    left, right = value.get("start"), value.get("end")
    date_only = lambda part: isinstance(part, str) and re.fullmatch(r"\d{4}-\d{2}-\d{2}", part)
    if date_only(left) and date_only(right):
        first, last = datetime.fromisoformat(left), datetime.fromisoformat(right)
        require(first <= last, "分析日期区间无效")
        # Platform CSV dates have an undisclosed day boundary. Keep the original
        # dates for display; only filtering uses the conservative civil envelope.
        start = first.replace(tzinfo=timezone.utc)-timedelta(hours=14)
        end = last.replace(tzinfo=timezone.utc)+timedelta(days=1, hours=12)
        require(end <= now+timedelta(days=3), "分析日期区间在未来")
        normalized = {"start": left, "end": right, "precision": "day",
                      "date_basis": value.get("date_basis", "platform_export_day")}
        if "includes_partial_day" in value:
            normalized["includes_partial_day"] = bool(value["includes_partial_day"])
        return normalized, start, end
    start, end = stamp(left), stamp(right)
    require(start < end and end <= now+timedelta(days=2), "分析区间无效")
    return {"start": start.isoformat(), "end": end.isoformat(), "precision": "second"}, start, end


def text(value, limit=20000):
    require(isinstance(value, str), "分析文本格式无效")
    require(len(value) <= limit, "分析文本超过限制")
    return value


def handle(value):
    require(isinstance(value, str), "账号格式无效")
    value = value.removeprefix("@")
    require(HANDLE.fullmatch(value), "X 账号格式无效")
    return value.lower()


def post_url(value, expected_handle=None):
    require(isinstance(value, str), "帖子链接无效")
    url = urlsplit(value)
    require(url.scheme == "https" and url.hostname in {"x.com", "www.x.com", "twitter.com", "www.twitter.com"}
            and not url.username and not url.password and url.port in (None, 443), "帖子必须是 X 原始链接")
    match = re.fullmatch(r"/([A-Za-z0-9_]{1,15})/status/([0-9]{1,25})(?:/(?:photo|video)/[1-4])?/?", url.path)
    require(match is not None, "帖子必须提供账号和数字 ID")
    author, ident = handle(match[1]), match[2]
    if expected_handle is not None:
        require(author == handle(expected_handle), "帖子作者与待分析账号不一致")
    return f"https://x.com/{author}/status/{ident}", author, ident


def source_url(value):
    require(isinstance(value, str), "证据链接格式无效")
    url = urlsplit(value)
    require(url.scheme == "https" and url.hostname in {"x.com", "www.x.com", "twitter.com", "www.twitter.com"}
            and not url.username and not url.password and url.port in (None, 443)
            and not url.fragment, "证据只能使用不带鉴权参数的 X 页面")
    if url.path.rstrip("/") in {"/i/account_analytics", "/i/account_analytics/content", "/i/account_analytics/overview"}:
        filters = parse_qsl(url.query, keep_blank_values=True)
        allowed = {
            "type": {"posts", "replies", "all"},
            "sort": {"date", "impressions", "likes", "engagements", "bookmarks", "replies", "reposts"},
            "dir": {"asc", "desc"},
        }
        require(len(filters) == len({key for key, _ in filters}) and all(
            (key == "days" and value.isdigit() and 1 <= int(value) <= 366)
            or key in allowed and value in allowed[key] for key, value in filters),
            "分析页证据包含未知或鉴权参数")
        return "https://x.com" + url.path.rstrip("/") + ("?" + urlencode(filters) if filters else "")
    require(not url.query, "帖子证据不能包含鉴权参数")
    if url.path.endswith("/analytics"):
        value = value.removesuffix("/analytics")
    return post_url(value)[0]


def metric(value):
    if value is None:
        return None
    require(type(value) in (int, float) and math.isfinite(value)
            and 0 <= value <= 10**15 and int(value) == value, "指标必须为非负整数或 null")
    return int(value)


def measurement(raw, precision=None, display=None):
    require(isinstance(raw, dict), "指标格式无效")
    precision, display = precision or {}, display or {}
    require(isinstance(precision, dict) and isinstance(display, dict), "指标精度格式无效")
    values, precisions, displays = {}, {}, {}
    for key in METRICS:
        values[key] = metric(raw.get(key))
        kind = precision.get(key, "unknown")
        require(kind in PRECISIONS, "指标精度无效")
        precisions[key] = kind if values[key] is not None else "unknown"
        if key in display:
            displays[key] = text(display[key], 120)
    return values, precisions, displays


def evidence_rows(rows, observed):
    require(isinstance(rows, list) and len(rows) <= 100, "证据列表无效")
    result = []
    for row in rows:
        require(isinstance(row, dict), "证据格式无效")
        when = stamp(row.get("observed_at", observed))
        result.append({"url": source_url(row["url"]), "observed_at": when.isoformat(),
                       "label": text(row.get("label", "X 数据"), 300)})
    return result


def normalize_collection(payload, *, expected_handle=None, now=None):
    """Validate a collector v1 snapshot and keep only documented private fields."""
    now = stamp(now or datetime.now(BEIJING))
    require(isinstance(payload, dict) and payload.get("version") == 1 and payload.get("platform") == "x",
            "仅支持 v1 X 复盘数据")
    account = payload.get("account")
    require(isinstance(account, dict), "缺少待分析账号")
    owner = handle(account.get("handle"))
    if expected_handle is not None:
        require(owner == handle(expected_handle), "采集账号与已确认账号不一致")
    collected = stamp(payload.get("collected_at"))
    require(collected <= now + timedelta(minutes=5), "采集时间在未来")
    window, start, end = period_bounds(payload.get("window", payload.get("period")), now)
    raw_posts = payload.get("posts")
    require(isinstance(raw_posts, list) and len(raw_posts) <= 10000, "帖子列表无效")
    posts = {}
    duplicate_count = 0
    for raw in raw_posts:
        require(isinstance(raw, dict), "帖子数据无效")
        url, author, ident = post_url(raw.get("url"), owner)
        require(str(raw.get("id", "")) == ident and handle(raw.get("author", owner)) == author,
                "帖子 ID 或作者与原帖链接不一致")
        observed = stamp(raw.get("observed_at"))
        require(observed <= collected + timedelta(minutes=5), "帖子观察时间超出采集时间")
        published = stamp(raw.get("published_at"), nullable=True)
        require(published is None or published <= observed, "发布时间晚于观察时间")
        published_date = raw.get("published_date")
        if published_date is not None:
            require(isinstance(published_date, str) and re.fullmatch(r"\d{4}-\d{2}-\d{2}", published_date), "帖子日期无效")
            datetime.fromisoformat(published_date)
        published_precision = raw.get("published_precision", "second" if published else "day" if published_date else "unknown")
        require(published_precision in {"second", "minute", "day", "unknown"}, "帖子时间精度无效")
        require(published is None or published_precision in {"second", "minute"}, "精确时间不能标为仅日期")
        kind, scope, media = raw.get("kind", "unknown"), raw.get("scope", "unknown"), raw.get("media_type", "unknown")
        require(kind in KINDS and scope in SCOPES and media in MEDIA, "帖子类型或题材无效")
        source = raw.get("metrics_source", "public_post")
        require(source in {"public_post", "post_analytics", "account_analytics"}, "指标来源无效")
        values, precisions, displays = measurement(raw.get("metrics", {}), raw.get("metric_precision"), raw.get("metric_display"))
        require(source != "public_post" or values["impressions"] is None and values["engagements"] is None,
                "公开帖子读数不能冒充后台曝光或后台互动")
        evidence = evidence_rows(raw.get("evidence", []), observed)
        require(evidence, "每条帖子须保留来源与观察时间")
        prompt_locked = raw.get("prompt_locked", False)
        require(type(prompt_locked) is bool, "原始提示词保护标记无效")
        event_id = raw.get("event_id")
        require(event_id is None or isinstance(event_id, str) and 0 < len(event_id) <= 200, "关联选题标识无效")
        scope_source = raw.get("scope_source", "publication_record" if event_id else "unverified")
        require(scope_source in {"publication_record", "verified_content", "unverified", "unknown"}, "题材依据无效")
        if published is not None:
            in_window = start <= published < end
        elif published_date:
            civil_day = datetime.fromisoformat(published_date).replace(tzinfo=timezone.utc)
            in_window = civil_day-timedelta(hours=14) < end and civil_day+timedelta(days=1, hours=12) >= start
        else:
            in_window = False
        row = {
            "id": ident, "url": url, "author": author, "published_at": published.isoformat() if published else None,
            "published_date": published_date or (published.date().isoformat() if published else None),
            "published_precision": published_precision, "published_date_basis": text(raw.get("published_date_basis", "unknown"), 100),
            "published_at_source": text(raw.get("published_at_source", "unknown"), 100), "text": text(raw.get("text", "")),
            "text_source": text(raw.get("text_source", "unknown"), 100),
            "text_format": text(raw.get("text_format", "unknown"), 100),
            "kind_source": text(raw.get("kind_source", "unknown"), 100),
            "kind": kind, "scope": scope, "scope_source": scope_source, "media_type": media,
            "event_id": event_id, "prompt_locked": prompt_locked, "metrics": values, "metric_precision": precisions,
            "metric_display": displays, "metrics_source": source, "observed_at": observed.isoformat(), "evidence": evidence,
            "analysis_exclusion": text(raw.get("analysis_exclusion", ""), 500),
            "in_window": in_window,
        }
        if ident in posts:
            duplicate_count += 1
            previous = posts[ident]
            # A newer observation wins; counts from repeated snapshots are never added.
            if (stamp(previous["observed_at"]), previous["metrics_source"] != "public_post") >= (observed, source != "public_post"):
                continue
        posts[ident] = row
    raw_coverage = payload.get("coverage", {})
    require(isinstance(raw_coverage, dict), "覆盖说明格式无效")
    prior_duplicates = raw_coverage.get("duplicate_observations", 0)
    require(type(prior_duplicates) is int and prior_duplicates >= 0, "重复观察数量无效")
    duplicate_count += prior_duplicates
    unavailable = []
    for row in raw_coverage.get("unavailable", []):
        require(isinstance(row, dict), "缺失记录格式无效")
        unavailable.append({"url": source_url(row["url"]) if row.get("url") else None,
                            "reason": text(row.get("reason", "未能读取"), 1000)})
    requested = raw_coverage.get("requested_posts")
    require(requested is None or type(requested) is int and requested >= 0, "目标样本数无效")
    notes = [text(note, 2000) for note in raw_coverage.get("notes", [])]
    result = {
        "version": 1, "platform": "x", "account": {"handle": owner},
        "window": window, "collected_at": collected.isoformat(),
        "posts": sorted(posts.values(), key=lambda row: (row["published_at"] or row["published_date"] or "", row["id"]), reverse=True),
        "coverage": {"requested_posts": requested, "observed_posts": len(posts), "duplicate_observations": duplicate_count,
                     "unavailable": unavailable, "notes": notes},
    }
    for key in ("observed_main_post_ids", "official_content_rows", "unclassified_csv_rows",
                "exact_timestamp_posts", "known_publication_posts"):
        if key in raw_coverage:
            value = raw_coverage[key]
            require(type(value) is int and value >= 0, "覆盖数量无效")
            result["coverage"][key] = value
    if "main_post_list_complete" in raw_coverage:
        require(type(raw_coverage["main_post_list_complete"]) is bool, "主帖列表覆盖说明无效")
        result["coverage"]["main_post_list_complete"] = raw_coverage["main_post_list_complete"]
    account_metrics = payload.get("account_metrics")
    if account_metrics is not None:
        require(isinstance(account_metrics, dict), "账户汇总格式无效")
        values, precisions, displays = measurement(account_metrics.get("metrics", {}), account_metrics.get("metric_precision"), account_metrics.get("metric_display"))
        period, _, _ = period_bounds(account_metrics.get("period", result["window"]), now)
        result["account_metrics"] = {
            "metrics": values, "metric_precision": precisions, "metric_display": displays,
            "period": period,
            "source_url": source_url(account_metrics.get("source_url", "https://x.com/i/account_analytics")),
            "observed_at": stamp(account_metrics.get("observed_at", collected)).isoformat(),
        }
        if "aggregation" in account_metrics:
            result["account_metrics"]["aggregation"] = text(account_metrics["aggregation"], 100)
        if "includes_posts_and_replies" in account_metrics:
            require(type(account_metrics["includes_posts_and_replies"]) is bool, "账户汇总范围无效")
            result["account_metrics"]["includes_posts_and_replies"] = account_metrics["includes_posts_and_replies"]
    series = payload.get("account_series", [])
    require(isinstance(series, list) and len(series) <= 1000, "账户每日数据无效")
    result["account_series"] = []
    for row in series:
        require(isinstance(row, dict) and isinstance(row.get("date"), str), "账户每日日期无效")
        datetime.fromisoformat(row["date"])
        values, precisions, displays = measurement(row.get("metrics", {}), row.get("metric_precision"), row.get("metric_display"))
        result["account_series"].append({"date": row["date"], "metrics": values,
                                         "metric_precision": precisions, "metric_display": displays})
    return result


def age_interval(post, now):
    if post["published_at"]:
        hours = (now - stamp(post["published_at"])).total_seconds() / 3600
        return max(0, hours), max(0, hours)
    if post["published_date"]:
        # CSV dates may use an undisclosed timezone. Bound all civil UTC offsets;
        # never invent an hour or treat the collection time as publication time.
        day = datetime.fromisoformat(post["published_date"]).replace(tzinfo=timezone.utc)
        earliest = day - timedelta(hours=14)
        latest = day + timedelta(days=1, hours=12)
        return max(0, (now-latest).total_seconds()/3600), max(0, (now-earliest).total_seconds()/3600)
    return None, None


def combined_precision(post, names):
    values = {post["metric_precision"].get(name, "unknown") for name in names}
    return "unknown" if "unknown" in values else "rounded" if "rounded" in values else "exact"


def rate(post, numerator, denominator):
    values = post["metrics"]
    names = list(numerator) + [denominator]
    if any(values.get(name) is None for name in names) or values[denominator] <= 0:
        return None
    return {"value": 100 * sum(values[name] for name in numerator) / values[denominator],
            "numerator": sum(values[name] for name in numerator), "denominator": values[denominator],
            "precision": combined_precision(post, names)}


def age_bucket(low, high):
    if low is None or high is None:
        return None
    edges = ((48, 96), (96, 168), (168, 336), (336, 720), (720, 2160))
    for left, right in edges:
        if left <= low <= high < right:
            return f"{left}-{right}h"
    return None


def features(post):
    body = re.sub(r"https?://\S+", "", post["text"])
    length = len(re.sub(r"\s+", "", body))
    lines = [line.strip() for line in body.splitlines() if line.strip()]
    first = lines[0] if lines else ""
    hook = "exclamation" if re.search(r"[!！]", first) else "question" if re.search(r"[?？]", first) else "plain"
    moment = stamp(post["published_at"], nullable=True)
    hour = moment.hour if moment else None
    return {"scope": post["scope"], "media_type": post["media_type"],
            "copy_length": None if not first else "short" if length <= 60 else "medium" if length <= 140 else "long",
            "hook_style": hook if first and post.get("text_format") not in {"csv_flattened", "flattened", "csv_whitespace_collapsed"} else None, "time_window": None if hour is None else
                "morning" if 6 <= hour < 12 else "afternoon" if 12 <= hour < 18 else "evening" if hour >= 18 else "overnight"}


def enriched(post, now):
    row = copy.deepcopy(post)
    # Maturity belongs to the captured measurements, not report rendering time.
    low, high = age_interval(row, min(now, stamp(row["observed_at"])))
    row["age_hours"], row["age_hours_upper"] = low, high
    row["mature"] = low is not None and low >= MIN_AGE_HOURS
    row["features"] = features(row)
    denominator = "impressions" if row["metrics_source"] != "public_post" else "views"
    core = rate(row, ("likes", "replies", "reposts"), denominator)
    official = rate(row, ("engagements",), "impressions") if row["metrics_source"] != "public_post" else None
    saves = rate(row, ("bookmarks",), denominator)
    row["rates"] = {"core_interaction_rate": core, "official_engagement_rate": official, "save_rate": saves}
    primary = official or core
    row["rate_basis"] = "official_engagements_per_impression" if official else f"core_interactions_per_{denominator}" if core else None
    row["comparison_rate"] = primary
    row["comparison_cohort"] = (
        f"{row['rate_basis']}|{age_bucket(low, high)}|10^{int(math.log10(primary['denominator']))}"
        if primary and primary["denominator"] >= 100 and age_bucket(low, high) else None)
    row["topic_verified"] = row["scope"] in FEATURES["scope"] and row["scope_source"] in {"publication_record", "verified_content"}
    row["analysis_eligible"] = bool(row["kind"] in {"post", "quote"} and row.get("in_window", True) and row["topic_verified"]
                                    and not row["analysis_exclusion"] and row["mature"] and row["comparison_cohort"])
    row["learning_eligible"] = bool(row["analysis_eligible"] and row["published_at"]
                                    and primary["precision"] == "exact")
    return row


def title(post):
    return next((line.strip()[:100] for line in post["text"].splitlines() if line.strip()), "无正文帖子")


def compare(posts):
    """Compare only matching metric, age and exposure cohorts; return observations."""
    output = []
    candidates = [post for post in posts if post["analysis_eligible"]]
    for dimension, values in FEATURES.items():
        for value, label in values.items():
            groups, controls, matched = [], [], []
            for cohort in sorted({post["comparison_cohort"] for post in candidates}):
                within = [post for post in candidates if post["comparison_cohort"] == cohort
                          and post["features"].get(dimension) is not None
                          and post["features"].get(dimension) in values]
                selected = [post for post in within if post["features"][dimension] == value]
                control = [post for post in within if post["features"][dimension] != value]
                if not selected or not control:
                    continue
                groups.extend(selected)
                controls.extend(control)
                left_median = median(post["comparison_rate"]["value"] for post in selected)
                right_median = median(post["comparison_rate"]["value"] for post in control)
                matched.append({"cohort": cohort, "group_ids": [post["id"] for post in selected],
                                "control_ids": [post["id"] for post in control],
                                "group_median": left_median, "control_median": right_median,
                                "balanced_weight": min(len(selected), len(control))})
            if not groups or not controls:
                continue
            group_value = median(post["comparison_rate"]["value"] for post in groups)
            control_value = median(post["comparison_rate"]["value"] for post in controls)
            # Ratios are only used when neither side is zero. Rates above 100% can
            # be valid because X counts multiple interactions by the same viewer.
            # Balance each matched cohort before combining effects; pooling
            # raw rates lets different age/exposure mixes produce Simpson reversals.
            ratios = [(part["group_median"] / part["control_median"], part["balanced_weight"])
                      for part in matched if part["group_median"] > 0 and part["control_median"] > 0]
            ratio = (math.exp(sum(weight * math.log(value) for value, weight in ratios) / sum(weight for _, weight in ratios))
                     if len(ratios) == len(matched) else None)
            enough = len(groups) >= MIN_GROUP and len(controls) >= MIN_GROUP
            direction = ("increase" if ratio is not None and ratio >= 1.25 and all(value >= 1 for value, _ in ratios)
                         else "decrease" if ratio is not None and ratio <= 0.8 and all(value <= 1 for value, _ in ratios)
                         else "observe")
            # Both sides must also be represented in each metric basis; combining
            # official and public engagement definitions never produces one effect.
            bases = {post["rate_basis"] for post in groups + controls}
            if len(bases) != 1:
                direction = "observe"
            output.append({
                "dimension": dimension, "value": value, "label": label, "group_n": len(groups),
                "control_n": len(controls), "group_median": group_value, "control_median": control_value,
                "ratio": ratio, "direction": direction, "enough": enough,
                "basis": next(iter(bases)) if len(bases) == 1 else "mixed",
                "group_ids": sorted({post["id"] for post in groups}),
                "control_ids": sorted({post["id"] for post in controls}),
                "eligible_learning_ids": sorted({post["id"] for post in groups + controls if post["learning_eligible"]}),
                "evidence": [post["url"] for post in groups + controls],
                "matched_cohorts": matched,
            })
    return output


def strategy_changes(comparisons, previous_reports, policy, now):
    changes = []
    weights = (policy or {}).get("weights", {})
    # A later report cannot reuse an older baseline to count the same successful
    # cohort as fresh evidence again. First-time maturity may still qualify.
    previously_learnable = set()
    for report in previous_reports:
        for old in report.get("comparisons", []):
            previously_learnable.update(old.get("eligible_learning_ids", []))
    for item in comparisons:
        if item["dimension"] not in {"scope", "media_type"}:
            continue
        if not item["enough"] or item["direction"] not in {"increase", "decrease"} or item["basis"] == "mixed":
            continue
        all_ids = set(item["group_ids"]) | set(item["control_ids"])
        if set(item["eligible_learning_ids"]) != all_ids:
            continue
        if (len(set(item["group_ids"]) - previously_learnable) < MIN_GROUP
                or len(set(item["control_ids"]) - previously_learnable) < MIN_GROUP):
            continue
        supported = None
        for report in previous_reports:
            try:
                previous_time = stamp(report.get("created_at"))
            except (ValueError, TypeError):
                continue
            if not timedelta(days=1) <= now-previous_time <= timedelta(days=45):
                continue
            for old in report.get("comparisons", []):
                if (old.get("dimension"), old.get("value"), old.get("basis"), old.get("direction")) != (
                        item["dimension"], item["value"], item["basis"], item["direction"]):
                    continue
                if not old.get("enough"):
                    continue
                old_ids = set(old.get("group_ids", [])) | set(old.get("control_ids", []))
                if set(old.get("eligible_learning_ids", [])) != old_ids:
                    continue
                # Re-observing the same popular post is never replication.
                if (len(set(item["group_ids"]) - old_ids) < MIN_GROUP
                        or len(set(item["control_ids"]) - old_ids) < MIN_GROUP):
                    continue
                supported = report["id"]
                break
            if supported:
                break
        if not supported:
            continue
        previous = weights.get(item["dimension"], {}).get(item["value"], 1.0)
        if type(previous) not in (float, int) or not math.isfinite(previous):
            previous = 1.0
        previous = max(POLICY_MIN, min(POLICY_MAX, float(previous)))
        updated = round(max(POLICY_MIN, min(POLICY_MAX, previous + (POLICY_STEP if item["direction"] == "increase" else -POLICY_STEP))), 2)
        if updated == previous:
            continue
        changes.append({
            "dimension": item["dimension"], "value": item["value"], "previous_weight": previous,
            "new_weight": updated, "expires_at": (now+timedelta(days=POLICY_DAYS)).isoformat(),
            "reason": f"{item['label']}在可比样本中方向连续一致；本轮含至少各 {MIN_GROUP} 条全新组内与对照帖子，仅作小幅偏好调整。",
            "evidence": item["evidence"], "supporting_report": supported,
            "group_n": item["group_n"], "control_n": item["control_n"],
        })
    # One dimension per report limits compounding from correlated content labels.
    changes.sort(key=lambda change: (-(change["group_n"] + change["control_n"]),
                                      list(FEATURES).index(change["dimension"]), change["value"]))
    return [change for change in changes if change["dimension"] == changes[0]["dimension"]][:2] if changes else []


def analyze_collection(collection, *, previous_reports=(), policy=None, now=None):
    now = stamp(now or collection["collected_at"])
    posts = [enriched(post, now) for post in collection["posts"]]
    known = [post for post in posts if post["kind"] in {"post", "quote"} and post.get("in_window", True)]
    mature = [post for post in known if post["mature"]]
    eligible = [post for post in posts if post["analysis_eligible"]]
    coverage = copy.deepcopy(collection["coverage"])
    coverage.update(
        observed_posts=len(posts), confirmed_posts=len(known),
        outside_window_posts=sum(not post.get("in_window", True) for post in posts), reply_posts=sum(post["kind"] == "reply" for post in posts),
        unknown_kind_posts=sum(post["kind"] == "unknown" for post in posts),
        matched_tool_posts=sum(bool(post["event_id"]) for post in posts),
        mature_posts=len(mature), comparable_posts=len(eligible),
        verified_topic_posts=sum(post["topic_verified"] for post in known),
        day_only_posts=sum(post["published_at"] is None and bool(post["published_date"]) for post in known),
        maturity_hours=MIN_AGE_HOURS,
    )
    metrics = []
    account = collection.get("account_metrics")
    if account:
        for key, value in account["metrics"].items():
            if value is None:
                continue
            metrics.append({"key": "account_" + key, "label": "账户区间" + LABELS[key], "value": value,
                            "unit": "count", "measured_posts": None, "precision": account["metric_precision"][key],
                            "definition": "X 账户后台指定区间汇总；不分摊到单帖，不与单帖累计值相加。",
                            "period": copy.deepcopy(account["period"])})
    for key in ("impressions", "views", "likes", "replies", "reposts", "bookmarks"):
        measured = [post for post in known if post["metrics"][key] is not None]
        value = sum(post["metrics"][key] for post in measured) if measured else None
        precisions = {post["metric_precision"][key] for post in measured}
        precision = "unknown" if not precisions or "unknown" in precisions else "rounded" if "rounded" in precisions else "exact"
        metrics.append({"key": key, "label": "已读主帖" + LABELS[key], "value": value, "unit": "count",
                        "measured_posts": len(measured), "precision": precision,
                        "definition": "仅已确认主帖与引用帖的可读累计值；缺测不按零处理，也不是账户区间总量。"})
    rankings = []
    for key, label in (("impressions", "后台曝光量"), ("views", "公开浏览量"),
                       ("official_engagement_rate", "后台互动率"), ("core_interaction_rate", "可见互动率"),
                       ("save_rate", "收藏率")):
        entries = []
        for post in known:
            raw = post["metrics"].get(key) if key in METRICS else post["rates"][key]
            value = raw if key in METRICS else raw["value"] if raw else None
            if value is None:
                continue
            basis = key if key in METRICS else post["rate_basis"] if key == "official_engagement_rate" else (
                "per_impression" if post["metrics_source"] != "public_post" else "per_public_view")
            entries.append({"id": post["id"], "url": post["url"], "title": title(post), "value": value,
                            "precision": post["metric_precision"][key] if key in METRICS else raw["precision"],
                            "age_hours": post["age_hours"], "published_precision": post["published_precision"],
                            "observed_at": post["observed_at"], "basis": basis,
                            "scope": post["scope"], "topic_verified": post["topic_verified"], "mature": post["mature"]})
        # Ratio rankings must keep each denominator/definition separate.
        for basis in sorted({entry["basis"] for entry in entries}):
            matching = sorted((entry for entry in entries if entry["basis"] == basis), key=lambda row: (-row["value"], row["id"]))[:5]
            rankings.append({"key": key, "basis": basis, "label": label + ("（公开浏览作分母）" if basis == "per_public_view" else "（曝光作分母）" if basis == "per_impression" else ""),
                             "unit": "count" if key in METRICS else "percent",
                             "definition": "按可读累计值排序；新帖和无题材证据的帖子仅观察。可见互动率=(赞+回复+转帖)/同口径曝光，后台互动率=后台互动次数/后台曝光。",
                             "posts": matching})
    comparisons = compare(posts)
    same_account = [report for report in previous_reports
                    if isinstance(report, dict) and isinstance(report.get("account"), dict)
                    and report["account"].get("handle", "").lower() == collection["account"]["handle"]
                    and report["account"].get("platform", "x") == "x"]
    changes = strategy_changes(comparisons, same_account, policy, now)
    hypotheses = []
    for item in sorted(comparisons, key=lambda row: (not row["enough"], -row["group_n"], row["dimension"], row["value"])):
        if item["direction"] == "observe":
            continue
        direction = "较高" if item["direction"] == "increase" else "较低"
        hypotheses.append({
            "title": ("小样本观察：" if not item["enough"] else "待验证：") + f"{item['label']}在可比组内的互动率表现{direction}",
            "detail": f"可比组 {item['group_n']} 条，对照 {item['control_n']} 条；按同口径、帖龄和曝光量级平衡后的组别/对照比值为 {item['ratio']:.2f}。这是观察关联，不能证明题材或写法造成了差异。" + (f"本轮不足每组 {MIN_GROUP} 条，不用于调整策略。" if not item["enough"] else ""),
            "next_step": "继续积累全新帖子，在相近帖龄和曝光量级下复核；每轮少量调整一个因素。",
            "sample_size": item["group_n"] + item["control_n"], "evidence": item["evidence"],
        })
    hypotheses = hypotheses[:8]
    highlights = []
    if known:
        readable = [post for post in known if post["metrics"]["impressions"] is not None]
        metric_key = "impressions"
        if not readable:
            readable = [post for post in known if post["metrics"]["views"] is not None]
            metric_key = "views"
        if readable:
            best = max(readable, key=lambda post: post["metrics"][metric_key])
            qualifier = "该帖题材尚未核实，作为账户背景观察。" if not best["topic_verified"] else "后续结合互动率与可比帖龄复核。"
            highlights.append({"title": f"本次已读主帖中，{LABELS[metric_key]}最高为 {best['metrics'][metric_key]:,}",
                               "detail": f"「{title(best)}」。{qualifier}", "evidence": [best["url"]], "confidence": "observed"})
    if coverage["day_only_posts"]:
        highlights.append({"title": "发布时间仍有精度限制",
                           "detail": f"{coverage['day_only_posts']} 条主帖只有日期，按保守帖龄判断，不能据此推断具体发布小时或自动调整偏好。",
                           "evidence": [], "confidence": "limited"})
    limitations = [
        "账户区间汇总、单帖累计曝光、公开浏览和视频播放是不同口径，未相加或互相替代。",
        "未读取的数据保持 null；可读的零值保持 0。四舍五入读数保留原始展示与精度。",
        "未满 48 小时的帖子仅作观察；比较按指标口径、帖龄段和曝光量级分层，仍不能推出因果关系。",
        "回复、未确认帖子类型、未核实题材及非目标内容不参与选题策略比较；互关等高互动不会直接带动选题权重。",
        "本轮重复读取同一帖子只保留最近一次观察；跨轮相同帖子不算新增独立证据。",
    ]
    if not changes:
        limitations.append("本轮没有达到自动调整门槛的稳定证据，保留现有选题与文案规则。")
    if coverage["outside_window_posts"]:
        limitations.append(f"{coverage['outside_window_posts']} 条记录不在可核实的分析区间内，已排除主帖统计和策略比较。")
    if coverage["unavailable"]:
        limitations.append(f"{len(coverage['unavailable'])} 个入口或帖子未能获取，结论仅覆盖已读样本。")
    summary = (f"读取 {len(posts)} 条记录，确认 {len(known)} 条主帖或引用帖；"
               f"其中 {len(mature)} 条达到保守 48 小时观察门槛，{len(eligible)} 条可进入目标题材的同口径比较。"
               + (f"生成 {len(changes)} 项小幅偏好调整建议。" if changes else "本轮建立数据基线并记录待验证规律，选题规则保持现状。"))
    sources = {}
    for post in posts:
        for row in post["evidence"]:
            sources[(row["url"], row["observed_at"])] = row
    if account:
        row = {"url": account["source_url"], "observed_at": account["observed_at"], "label": "X 账户数据分析"}
        sources[(row["url"], row["observed_at"])] = row
    status = "partial" if coverage["unavailable"] else "complete" if len(eligible) >= 10 else "baseline"
    return {
        "status": status, "coverage": coverage, "summary": summary, "metrics": metrics, "highlights": highlights,
        "rankings": rankings, "hypotheses": hypotheses, "strategy_changes": changes,
        "validation": [
            "下一轮只用全新帖子验证本轮假设，保留原始指标、观察时间与来源。",
            "自动偏好单次最多调整 0.05，范围 0.85—1.15，有效期 14 天；不修改质量门槛、事实核验、原始提示词或每天三次各 50 条。",
            "发布时间分析只使用确切时间，报告偏好不构成自动发布或修改既定选题更新时段。",
        ],
        "sources": list(sources.values()), "limitations": limitations,
        "comparisons": comparisons, "posts": posts,
    }
