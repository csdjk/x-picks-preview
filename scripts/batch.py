"""Build a small public Pages input from an explicit day of checked local drafts."""

import argparse
import hashlib
import json
import math
import os
import re
import shutil
import sqlite3
import stat
import sys
import tempfile
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from urllib.parse import urlsplit
from zipfile import ZIP_STORED, ZipFile, ZipInfo

BEIJING = timezone(timedelta(hours=8))
MAX_SITE_BYTES = 900 * 1024 ** 2
MAX_MANIFEST_BYTES = 256 * 1024
MANIFEST = "data/latest.json"
EVENT = re.compile(r"[a-z0-9][a-z0-9._-]{0,139}")
SCOPE = {"game", "ai", "github"}
SOURCE_TYPES = {"official", "discovery", "evidence"}
FORMAT = {".png": "image", ".jpg": "image", ".jpeg": "image", ".gif": "gif", ".mp4": "video"}


def require(condition, message):
    if not condition:
        raise ValueError(message)


def timestamp(value):
    parsed = datetime.fromisoformat(value)
    require(parsed.utcoffset() is not None, "时间必须包含时区")
    return parsed.astimezone(BEIJING)


def https(value):
    if not isinstance(value, str) or not value or any(c.isspace() or ord(c) < 32 for c in value):
        return False
    url = urlsplit(value)
    return url.scheme == "https" and bool(url.hostname) and not (url.username or url.password)


def digest(path):
    with path.open("rb") as source:
        return hashlib.file_digest(source, "sha256").hexdigest()


def inside(workspace, value):
    path = (workspace / value).resolve(strict=True)
    require(path.is_relative_to(workspace) and path.is_file(), "源文件须位于 X 工作目录内")
    return path


def score_valid(value):
    return type(value) in (int, float) and math.isfinite(value) and 80 <= value <= 100


def validate_manifest(batch):
    require(isinstance(batch, dict) and set(batch) == {"version", "date", "updated_at", "items"},
            "公开清单字段不匹配")
    day = date.fromisoformat(batch["date"])
    version = batch["version"]
    require(type(version) is int and version in {1, 2} and timestamp(batch["updated_at"]).date() == day,
            "清单版本或日期不匹配")
    items = batch["items"]
    require(isinstance(items, list) and len(items) <= 20, "每期最多 20 条")
    ids = set()
    projects = set()
    media = {}
    for entry in items:
        fields = {"id", "title", "scope", "topic", "url", "body", "score", "original", "media"}
        if version == 2:
            fields.add("sources")
        require(isinstance(entry, dict) and set(entry) == fields, "稿件字段不匹配")
        event = entry["id"]
        require(isinstance(event, str) and bool(EVENT.fullmatch(event)) and event not in ids, "看点标识无效或重复")
        ids.add(event)
        require(entry["scope"] in SCOPE and score_valid(entry["score"]), f"{event} 的范围或质量分不符")
        for key, limit in (("title", 100), ("topic", 110), ("body", 2500)):
            value = entry[key]
            require(isinstance(value, str) and 0 < len(value.strip()) <= limit and "\x00" not in value,
                    f"{event} 的 {key} 无效")
        body = entry["body"].splitlines()
        url = entry["url"]
        require(type(entry["original"]) is bool, f"{event} 缺少原创标记")
        if url:
            require(https(url) and body[-1] == url and any(line.strip() for line in body[:-1]),
                    f"{event} 的正文末行与官方直达地址不一致")
            if not entry["original"]:
                require(url not in projects, f"{event} 重复使用官方地址")
                projects.add(url)
        else:
            require(url == "" and entry["original"], f"{event} 缺少官方直达地址")
        if version == 2:
            sources = entry["sources"]
            require(isinstance(sources, list) and 1 <= len(sources) <= 8, f"{event} 缺可打开的来源")
            source_urls = set()
            for link in sources:
                require(isinstance(link, dict) and set(link) == {"kind", "label", "url"}, f"{event} 的来源字段不匹配")
                require(link["kind"] in SOURCE_TYPES and https(link["url"]) and link["url"] not in source_urls
                        and isinstance(link["label"], str) and 0 < len(link["label"].strip()) <= 100,
                        f"{event} 的来源无效或重复")
                source_urls.add(link["url"])
            if url:
                require(sources[0]["url"] == url and sources[0]["kind"] == "official", f"{event} 需先列主来源")
        asset = entry["media"]
        if asset is None:
            continue
        require(isinstance(asset, dict) and set(asset) == {"type", "path", "filename", "source", "sha256"},
                f"{event} 的附件字段不匹配")
        sha = asset["sha256"]
        require(isinstance(sha, str) and bool(re.fullmatch(r"[a-f0-9]{64}", sha)) and https(asset["source"]),
                f"{event} 缺附件指纹或来源")
        file = asset["filename"]
        require(isinstance(file, str) and not re.search(r'[<>:"/\\|?*\x00-\x1f]', file) and len(file) <= 180,
                f"{event} 的附件文件名无效")
        ext = Path(file).suffix.lower()
        expected_path = f"media/{sha}{ext}"
        require(ext in FORMAT and asset["type"] == FORMAT[ext] and asset["path"] == expected_path,
                f"{event} 的附件地址或格式不符")
        media[expected_path] = sha
    return media


def validate_archive(path, site=None):
    with ZipFile(path) as archive:
        members = archive.infolist()
        require(len(members) <= 21 and sum(info.file_size for info in members) <= MAX_SITE_BYTES, "超出单期站点容量")
        names = {info.filename for info in members}
        require(len(names) == len(members) and MANIFEST in names, "压缩包缺少唯一清单")
        require(archive.getinfo(MANIFEST).file_size <= MAX_MANIFEST_BYTES, "清单超出大小限制")
        require(not any(info.is_dir() or stat.S_ISLNK(info.external_attr >> 16) for info in members),
                "压缩包不能包含目录或链接条目")
        raw = archive.read(MANIFEST)
        batch = json.loads(raw)
        media = validate_manifest(batch)
        require(names == {MANIFEST, *media}, "压缩包包含清单之外的文件，或缺少附件")
        for name, expected in media.items():
            with archive.open(name) as stream:
                require(hashlib.file_digest(stream, "sha256").hexdigest() == expected, "附件和提交指纹不一致")
        if site:
            for name in names:
                dest = site / name
                dest.parent.mkdir(parents=True, exist_ok=True)
                with archive.open(name) as source, dest.open("wb") as output:
                    shutil.copyfileobj(source, output)
    return batch


def collect_sources(source, candidate):
    links = {}
    def add(kind, label, url):
        if https(url) and url not in links:
            links[url] = {"kind": kind, "label": label, "url": url}
    primary = candidate["url"]
    original = candidate.get("content_kind") == "original_summary"
    add("official", "主参考资料" if original else "官方来源", primary)
    for link in source.get("sources", []):
        require(isinstance(link, dict) and set(link) == {"kind", "label", "url"}
                and link["kind"] in SOURCE_TYPES and https(link["url"]), "选题来源须为已核对的公开 HTTPS 地址")
        add(link["kind"], link["label"], link["url"])
    add("discovery", "X 代表帖", candidate.get("post"))
    add("discovery", "发现出处", candidate.get("discovered_from"))
    return list(links.values())


def read_selection(file, workspace, skill, rules=None):
    sys.path.insert(0, str(skill / "scripts"))
    import noon
    import pool
    from feedback_rules import WINDOW, priority

    spec = json.loads(file.read_text(encoding="utf-8-sig"))
    require(set(spec) == {"date", "updated_at", "items"}, "输入须提供日期、更新时间和指定稿件")
    now = datetime.now(BEIJING)
    day = date.fromisoformat(spec["date"])
    updated = timestamp(spec["updated_at"])
    require(day == now.date() == updated.date() and updated <= now, "只导出北京时间当天已备好的选题")
    if rules and now - timestamp(rules["as_of"]) > WINDOW:
        rules = None
    selected = spec["items"]
    require(isinstance(selected, list) and len(selected) <= 20, "每期最多 20 条")
    paths = {}
    items = []
    db_path = workspace / "发布记录.sqlite3"
    with sqlite3.connect(db_path.as_uri() + "?mode=ro", uri=True) as db:
        db.row_factory = sqlite3.Row
        for source in selected:
            event = source["event"]
            if rules and event in rules["excluded"]:
                continue
            row = pool.latest(db, event)
            require(row is not None, f"{event} 未登记候选池")
            reason = pool.blocked(db, row, now, now)
            require(not reason, f"{event} 暂不可入选：{reason}")
            candidate = json.loads(row["data"])
            body = inside(workspace, source["text"]).read_text(encoding="utf-8-sig").strip()
            url = candidate["url"]
            media = None
            if "media" in source:
                review = source["media"]
                asset = inside(workspace, review["file"])
                actual = digest(asset)
                require(actual == review["sha256"], f"{event} 附件和质检指纹不一致")
                require(review["media_kind"] == candidate.get("media_kind")
                        and actual == candidate.get("sha256")
                        and review["media_url"] == candidate.get("media_url"),
                        f"{event} 的附件与最新候选池状态不一致")
                noon.check_media(asset, review)
                name = f"media/{actual}{asset.suffix.lower()}"
                paths[name] = asset
                media = {"type": FORMAT[asset.suffix.lower()], "path": name, "filename": asset.name,
                         "source": review["media_url"], "sha256": actual}
            else:
                require(candidate.get("media_kind") == "text_only", f"{event} 缺少候选池指定的附件")
            items.append({"id": event, "title": source["title"], "scope": candidate["scope"],
                          "topic": candidate["topic"], "body": body, "url": url, "score": pool.score(candidate)[1],
                          "original": candidate.get("content_kind") == pool.ORIGINAL_KIND, "media": media,
                          "sources": collect_sources(source, candidate)})
    def ranking(entry):
        return priority(entry, rules) if rules else entry["score"]

    batch = {"version": 2, "date": day.isoformat(), "updated_at": spec["updated_at"],
             "items": sorted(items, key=ranking, reverse=True)}
    validate_manifest(batch)
    return batch, paths


def create_archive(path, batch, paths):
    require(sum(asset.stat().st_size for asset in paths.values()) <= MAX_SITE_BYTES - MAX_MANIFEST_BYTES,
            "本期素材过大，保留符合容量的最高分选题")
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=path.parent, suffix=".zip", delete=False) as temporary:
        pending = Path(temporary.name)
    try:
        with ZipFile(pending, "w", compression=ZIP_STORED) as archive:
            raw = json.dumps(batch, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
            archive.writestr(ZipInfo(MANIFEST), raw)
            for name, asset in sorted(paths.items()):
                with asset.open("rb") as source, archive.open(ZipInfo(name), mode="w") as dest:
                    shutil.copyfileobj(source, dest)
        validate_archive(pending)
        os.replace(pending, path)
    finally:
        pending.unlink(missing_ok=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    build = commands.add_parser("build")
    build.add_argument("selection", type=Path)
    build.add_argument("output", type=Path)
    build.add_argument("--rules", type=Path, help="本期从站主反馈生成的排序规则")
    build.add_argument("--workspace", type=Path, default=Path(__file__).resolve().parents[2])
    build.add_argument("--skill", type=Path, default=Path.home() / ".codex/skills/lcl-x-dev-picks")
    verify = commands.add_parser("verify")
    verify.add_argument("archive", type=Path)
    verify.add_argument("--site", type=Path)
    args = parser.parse_args()
    try:
        if args.command == "build":
            rules = json.loads(args.rules.read_text(encoding="utf-8")) if args.rules else None
            batch, media = read_selection(args.selection, args.workspace.resolve(), args.skill.resolve(), rules)
            create_archive(args.output, batch, media)
        else:
            batch = validate_archive(args.archive, args.site)
        print(json.dumps({"date": batch["date"], "updated_at": batch["updated_at"], "items": len(batch["items"])}))
    except (KeyError, OSError, RuntimeError, ValueError, sqlite3.Error) as error:
        parser.exit(1, f"{error}\n")


if __name__ == "__main__":
    main()
