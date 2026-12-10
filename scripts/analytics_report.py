"""Immutable private JSON/Markdown reports for X publication reviews."""
from __future__ import annotations

import copy
import json
import os
import re
import tempfile
from datetime import datetime
from pathlib import Path

from analytics_model import BEIJING, analyze_collection, normalize_collection, require, stamp

REPORT_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9_-]{0,99}")
PROJECT = Path(__file__).resolve().parents[1]


def build_report(collection, report_id, *, previous_reports=(), policy=None, now=None, trigger="manual"):
    require(isinstance(report_id, str) and REPORT_ID.fullmatch(report_id), "报告标识无效")
    require(trigger in {"manual", "scheduled"}, "报告触发方式无效")
    moment = stamp(now or datetime.now(BEIJING))
    normalized = normalize_collection(collection, now=moment)
    analysis = analyze_collection(normalized, previous_reports=previous_reports, policy=policy, now=moment)
    return {
        "version": 1, "id": report_id, "created_at": moment.isoformat(),
        "title": f"X 发布效果复盘 · {moment.strftime('%m 月 %d 日')}",
        "period": copy.deepcopy(normalized["window"]), "account": {"platform": "x", **normalized["account"]},
        "trigger": trigger, "privacy": "local_only", **analysis,
        "account_metrics": copy.deepcopy(normalized.get("account_metrics")),
        "account_series": copy.deepcopy(normalized.get("account_series", [])),
        "collection_at": normalized["collected_at"],
    }


def escaped(value):
    value = str(value)
    for original, replacement in (("&", "&amp;"), ("<", "&lt;"), (">", "&gt;")):
        value = value.replace(original, replacement)
    return re.sub(r"([\\" + chr(96) + r"*_\[\]|])", r"\\\1", value).replace("\r", "").replace("\n", " ")


def display(value, unit="count", precision="exact"):
    if value is None:
        return "未读取"
    number = f"{value:,.2f}%" if unit == "percent" else f"{value:,}"
    return ("约 " if precision == "rounded" else "") + number


def markdown_report(report):
    coverage = report.get("coverage", {})
    period = report.get("period", {})
    account = report.get("account", {})
    lines = [
        "# " + escaped(report["title"]), "",
        f"账号：@{escaped(account.get('handle', ''))}  ",
        f"报告时间：{escaped(report['created_at'])}  ",
        f"分析区间：{escaped(period.get('start', ''))} 至 {escaped(period.get('end', ''))}" + ("（平台导出日期，日界未指定）" if period.get("precision") == "day" else ""), "",
        report.get("summary", ""), "",
        "## 数据覆盖", "",
        f"- 已读取：{coverage.get('observed_posts', 0)} 条记录。",
        f"- 已确认主帖或引用帖：{coverage.get('confirmed_posts', 0)} 条。",
        f"- 关联选题工具：{coverage.get('matched_tool_posts', 0)} 条。",
        f"- 达到保守 48 小时门槛：{coverage.get('mature_posts', 0)} 条。",
        f"- 可作目标题材同口径比较：{coverage.get('comparable_posts', 0)} 条。",
        f"- 仅有发布日期：{coverage.get('day_only_posts', 0)} 条；不推断具体发布小时。",
        f"- 回复：{coverage.get('reply_posts', 0)} 条；类型未确认：{coverage.get('unknown_kind_posts', 0)} 条。", "",
        "## 指标", "", "| 指标 | 数值 | 可读主帖数 |", "|---|---:|---:|",
    ]
    for item in report.get("metrics", []):
        count = item.get("measured_posts")
        lines.append(f"| {escaped(item['label'])} | {display(item.get('value'), item.get('unit', 'count'), item.get('precision', 'unknown'))} | {count if count is not None else '账户汇总'} |")
    lines.extend(["", "账户区间汇总与主帖累计值口径不同；公开浏览量、后台曝光量和视频播放量分别呈现。缺失值不是零。", "", "## 观察结果", ""])
    for item in report.get("highlights", []):
        lines.extend(["### " + escaped(item["title"]), "", escaped(item["detail"]), ""])
        if item.get("evidence"):
            lines.extend(["来源：" + "、".join(f"[原帖 {i+1}]({url})" for i, url in enumerate(item["evidence"])), ""])
    if not report.get("highlights"):
        lines.extend(["本轮没有足够的可读帖子形成观察结论。", ""])
    lines.extend(["## 帖子表现", ""])
    for ranking in report.get("rankings", []):
        lines.extend(["### " + escaped(ranking["label"]), "", ranking["definition"], "",
                      "| 帖子 | 数值 | 保守帖龄 |", "|---|---:|---:|"])
        for post in ranking["posts"]:
            age = f"{post['age_hours']:.1f} 小时" if post.get("age_hours") is not None else "未知"
            lines.append(f"| [{escaped(post['title'])}]({post['url']}) | {display(post.get('value'), ranking['unit'], post.get('precision', 'unknown'))} | {age} |")
        lines.append("")
    lines.extend(["## 待验证规律", ""])
    for item in report.get("hypotheses", []):
        lines.extend(["### " + escaped(item["title"]), "", escaped(item["detail"]), "", "下一步：" + escaped(item["next_step"]), ""])
    if not report.get("hypotheses"):
        lines.extend(["本轮尚未形成足够可比的组别，先积累基线和全新帖子。", ""])
    lines.extend(["## 选题策略调整", ""])
    changes = report.get("strategy_changes", [])
    for item in changes:
        state = item.get("application_status", "已应用" if item.get("applied") else "未应用" if item.get("applied") is False else "建议")
        lines.extend([
            f"- **{escaped(item['dimension'])} / {escaped(item['value'])}**：{item['previous_weight']:.2f} → {item['new_weight']:.2f}；{escaped(state)}。",
            "  - 依据：" + escaped(item["reason"]),
            "  - 有效期至：" + escaped(item["expires_at"]),
        ])
    if not changes:
        lines.append("本轮保留现有规则，没有达到自动调整门槛的稳定证据。")
    ai = report.get("ai_analysis")
    if isinstance(ai, dict):
        lines.extend(["", "## AI 解读", ""])
        if ai.get("status") == "ready":
            if ai.get("warning"):
                lines.extend([escaped(ai["warning"]), ""])
            excluded = ai.get("excluded_items", {})
            if isinstance(excluded, dict):
                counts = [f"{label} {excluded[key]} 条" for key, label in (
                    ("observations", "内容观察"), ("hypotheses", "待验证判断"), ("copy_suggestions", "文案建议"))
                    if type(excluded.get(key)) is int and excluded[key] > 0]
                if counts:
                    lines.extend(["核验未通过并已隔离：" + "、".join(counts) + "。", ""])
            originals = {post["id"]: post["url"] for post in report.get("posts", [])}
            if ai.get("summary"):
                lines.extend([escaped(ai["summary"]), ""])
            for key, heading in (("observations", "内容观察"), ("hypotheses", "待验证判断")):
                items = ai.get(key, [])
                if items:
                    lines.extend(["### " + heading, ""])
                    for item in items:
                        lines.append("- " + escaped(item["text"]))
                        if item.get("next_step"):
                            lines.append("  - 下一步：" + escaped(item["next_step"]))
                        refs = [ident for ident in item.get("post_ids", []) if ident in originals]
                        if refs:
                            lines.append("  - 依据：" + "、".join(f"[原帖 {index+1}]({originals[ident]})" for index, ident in enumerate(refs)))
                    lines.append("")
            if ai.get("copy_suggestions"):
                lines.extend(["### 文案建议", ""])
                for item in ai["copy_suggestions"]:
                    if item.get("post_id") in originals:
                        lines.extend([f"[对应原帖]({originals[item['post_id']]})", ""])
                    lines.extend("> " + escaped(line) for line in item["copy"].splitlines())
                    lines.extend(["", "调整依据：" + escaped(item["rationale"]), ""])
        else:
            lines.extend([escaped(ai.get("warning", "本轮 AI 解读暂未取得，以上确定性分析仍可查看。")), ""])
    lines.extend(["", "## 下轮验证", ""])
    lines.extend("- " + escaped(item) for item in report.get("validation", []))
    lines.extend(["", "## 适用范围与限制", ""])
    lines.extend("- " + escaped(item) for item in report.get("limitations", []))
    for unavailable in coverage.get("unavailable", []):
        link = f"[入口]({unavailable['url']})" if unavailable.get("url") else "入口"
        lines.append(f"- 未读取 {link}：{escaped(unavailable['reason'])}")
    for note in coverage.get("notes", []):
        lines.append("- " + escaped(note))
    lines.extend(["", "## 数据来源", ""])
    for source in report.get("sources", []):
        lines.append(f"- [{escaped(source['label'])}]({source['url']})；观察于 {escaped(source['observed_at'])}。")
    lines.extend(["", "本报告包含个人账号分析，保存在本机，不写入公开站点。", ""])
    return "\n".join(lines)


def private_directory(directory):
    directory = Path(directory).resolve()
    require(directory != PROJECT and PROJECT not in directory.parents,
            "账号复盘报告必须保存在项目仓库之外的私有目录")
    return directory


def atomic_write(path, body):
    pending = None
    try:
        with tempfile.NamedTemporaryFile(dir=path.parent, suffix=".pending", delete=False) as staged:
            pending = Path(staged.name)
            staged.write(body)
            staged.flush()
            os.fsync(staged.fileno())
        os.replace(pending, path)
    finally:
        if pending is not None:
            pending.unlink(missing_ok=True)


def save_report(directory, report, *, repair_exports=False):
    """Commit immutable JSON last, after the complete Markdown view is saved.

    All serialization happens before filesystem mutations. If storage fails,
    a Markdown-only orphan is replaceable on retry; JSON is the indexable commit.
    repair_exports is reserved for a complete authoritative SQLite report: it
    rebuilds damaged derived exports without changing the report in the database.
    """
    directory = private_directory(directory)
    require(isinstance(report, dict) and report.get("version") == 1
            and report.get("privacy") == "local_only" and isinstance(report.get("id"), str)
            and REPORT_ID.fullmatch(report["id"]), "复盘报告格式无效")
    raw = json.dumps(report, ensure_ascii=False, indent=2, allow_nan=False).encode("utf-8")
    body = markdown_report(report).encode("utf-8")
    directory.mkdir(parents=True, exist_ok=True)
    json_path = directory / (report["id"] + ".json")
    markdown_path = directory / (report["id"] + ".md")
    require(not json_path.is_symlink() and not markdown_path.is_symlink(), "报告路径不能指向其他位置")
    require(type(repair_exports) is bool, "报告修复标记无效")
    if json_path.exists() and not repair_exports:
        previous = json.loads(json_path.read_text(encoding="utf-8"))
        require(previous == report, "已存档的分析报告不能被覆盖")
    if not markdown_path.exists() or markdown_path.read_bytes() != body:
        atomic_write(markdown_path, body)
    if not json_path.exists() or repair_exports and json_path.read_bytes() != raw:
        atomic_write(json_path, raw)
    return {"json": str(json_path), "markdown": str(markdown_path)}


def load_report(directory, report_id):
    directory = private_directory(directory)
    require(isinstance(report_id, str) and REPORT_ID.fullmatch(report_id), "报告标识无效")
    path = directory / (report_id + ".json")
    require(path.is_file() and not path.is_symlink() and path.stat().st_size <= 30 * 1024 * 1024, "分析报告不存在")
    value = json.loads(path.read_text(encoding="utf-8"))
    require(isinstance(value, dict) and value.get("id") == report_id
            and value.get("version") == 1 and value.get("privacy") == "local_only", "分析报告格式无效")
    return value


def load_reports(directory, limit=100):
    directory = private_directory(directory)
    require(type(limit) is int and 1 <= limit <= 1000, "报告读取数量无效")
    if not directory.exists():
        return []
    records = []
    for path in directory.glob("*.json"):
        try:
            if REPORT_ID.fullmatch(path.stem):
                report = load_report(directory, path.stem)
                stamp(report["created_at"])
                records.append(report)
        except (OSError, ValueError, KeyError, TypeError, json.JSONDecodeError):
            continue
    return sorted(records, key=lambda item: stamp(item["created_at"]), reverse=True)[:limit]
