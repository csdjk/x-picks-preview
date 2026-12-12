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
import subprocess
import sys
import tempfile
from contextlib import closing, nullcontext
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from urllib.parse import urlsplit
from zipfile import ZIP_STORED, BadZipFile, ZipFile, ZipInfo

from platform_copy import validate_xhs, enrich_platform_tags
from copy_policy import (project_resource, with_project_link, validate_publish_body, editorial_text,
                         validate_core_facts)
from generation_prompt import AI_ART_KIND, validate_prompt

BEIJING = timezone(timedelta(hours=8))
DAILY_TARGET = 50
MAX_SITE_BYTES = 900 * 1024 ** 2
MAX_MANIFEST_BYTES = 640 * 1024
MANIFEST = "data/latest.json"
EVENT = re.compile(r"[a-z0-9][a-z0-9._-]{0,139}")
SCOPE = {"game", "ai", "github", "art"}
SOURCE_TYPES = {"official", "discovery", "evidence"}
FORMAT = {".png": "image", ".jpg": "image", ".jpeg": "image", ".gif": "gif", ".mp4": "video"}


def require(condition, message):
    if not condition:
        raise ValueError(message)


def timestamp(value):
    require(isinstance(value, str), "时间必须是包含时区的日期时间字符串")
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


def validate_public_reason(reason):
    require(isinstance(reason, dict) and set(reason) == {"difference", "takeaway"},
            "入选理由须提供已审定的 difference 和 takeaway 两句公开文案")
    for value in reason.values():
        require(isinstance(value, str) and value.isprintable() and value == value.strip() and 4 <= len(value) <= 180,
                "每句公开入选理由须为 4 至 180 个字符")
        require(not re.search(r"[\\<>]|://|(?:^|[\s（(])(?:/|\.\.?/|~/)|[a-z]:/|"
                              r"/(?:home|users|mnt|tmp|var|private|workspace|etc)/|[\w.-]+\.(?:sqlite3?|jsonl)\b|"
                              r"[\w.+-]+@[\w.-]+\.[a-z]{2,}|[A-Za-z0-9_+/=-]{32,}|"
                              r"(?:token|password|secret|api[_-]?key|密钥|口令)\s*[:=：]|"
                              r"gh[pousr]_|github_pat_|sk-[\w-]+|候选池|内部记录|质检记录|发布记录\.sqlite3",
                              value, re.IGNORECASE), "入选理由含非公开信息，请改写为简短公开文案")
    return reason


def reviewed_reason(source, candidate):
    quality = candidate.get("quality") or {}
    fields = ("difference", "takeaway")
    require(all(isinstance(quality.get(key), str) and quality[key].strip() for key in fields),
            f"{source['event']} 缺少评选依据")
    approved = source.get("public_reason")
    if approved is True:
        approved = {key: quality[key] for key in fields}
    return validate_public_reason(approved)


def companion_field(media_type):
    return {"video": "poster", "image": "preview_video"}.get(media_type)


def companion_fingerprint(name, field):
    extension = r"(?:jpg|jpeg|png)" if field == "poster" else "mp4"
    match = re.fullmatch(rf"media/([a-f0-9]{{64}})\.{extension}", name) if isinstance(name, str) else None
    require(match is not None, "预览视频或封面路径与格式不符")
    return match[1]


GITHUB_ROUTE = re.compile(r"/([a-zA-Z0-9](?:[a-zA-Z0-9-]{0,38}))/([a-zA-Z0-9_.-]+)/?")
GITHUB_RESERVED = {"orgs", "users", "teams", "settings", "topics", "collections", "marketplace",
                   "trending", "apps", "features", "sponsors", "enterprise", "about", "resources"}


def repository_url(value, *, allow_resource=False):
    if not https(value):
        return None
    url = urlsplit(value)
    if url.netloc.lower() not in {"github.com", "www.github.com"}:
        return None
    if not allow_resource and (url.query or url.fragment):
        return None
    parts = url.path.strip("/").split("/")
    if allow_resource and len(parts) > 2 and parts[2] in {"stargazers", "releases", "tree", "blob", "commit", "tags"}:
        parts = parts[:2]
    path = "/" + "/".join(parts)
    match = GITHUB_ROUTE.fullmatch(path)
    if not match or match[1].lower() in GITHUB_RESERVED or match[2] in {".", ".."}:
        return None
    return f"https://github.com/{match[1]}/{match[2]}"


def project_repository(candidate):
    # Only the upstream used in the candidate review can make a work a repository pick.
    raw = candidate.get("github_repo") or candidate.get("stars_url")
    if raw:
        url = repository_url(raw, allow_resource=True)
        require(url, "上游仓库须填写经核实的 GitHub 仓库根地址")
    else:
        reviewed_primary = candidate["scope"] == "github" or type(candidate.get("stars")) is int
        url = repository_url(candidate["url"], allow_resource=True) if reviewed_primary else None
    if not url:
        require(candidate["scope"] != "github", "GitHub 专题须核实上游并填 github_repo")
        return None
    domain = candidate.get("github_domain") if candidate["scope"] == "github" else candidate["scope"]
    return {"url": url, "domain": domain, "stars": candidate.get("stars")}


def preferred_project_link(source, candidate, body, *, modern=False):
    """Keep the reviewed work page for source checks; accept its verified repository in copy."""
    website = source.get("official_website") or candidate.get("official_website")
    if not website:
        return candidate, body
    require(project_resource(website) and urlsplit(website).hostname.removeprefix("www.") !=
            "github.com", "official_website 须指向已核实的具体项目官网")
    match = source.get("work_match", candidate.get("work_match"))
    require(isinstance(match, dict) and match.get("work_url") == website,
            "请在 work_match 中核对与该代表帖一致的项目官网")
    repository = project_repository(candidate) if candidate.get("content_kind") != "original_summary" else None
    preferred = repository["url"] if repository else website
    if modern:
        return {**candidate, "url": website}, with_project_link(
            body, preferred, known=(candidate["url"], website, preferred))
    text, separator, last_line = body.rpartition("\n")
    require(separator and last_line in (candidate["url"], website, preferred),
            "正文末行须单列已核实的旧入口、项目官网或上游仓库")
    return {**candidate, "url": website}, text + separator + preferred


def posting_entry(entry):
    """Choose the reviewed upstream for publishing without changing work/media evidence."""
    repository = entry.get("repository")
    if not repository or entry.get("original"):
        return entry
    validate_repository(entry)
    url = repository["url"]
    text, separator, last_line = entry["body"].rpartition("\n")
    require(separator and text.strip() and last_line in (entry["url"], url),
            "正文末行须单列已核实的作品入口或上游仓库")
    sources = [{"kind": "official", "label": "项目仓库", "url": url},
               *(link for link in entry["sources"] if link["url"].lower() != url.lower())]
    return {**entry, "url": url, "body": text + separator + url, "sources": sources}


def validate_repository(entry):
    repo = entry["repository"]
    if repo is None:
        require(entry["scope"] != "github", "GitHub 专题缺少上游仓库")
        return
    require(isinstance(repo, dict) and set(repo) == {"url", "domain", "stars"}, "上游仓库字段不符")
    url = repo["url"]
    require(isinstance(url, str) and repository_url(url) == url, "上游仓库地址无效")
    require(repo["domain"] in (None, "game", "ai", "art") and
            (entry["scope"] == "github" or repo["domain"] == entry["scope"]), "仓库关联领域无效")
    require(repo["stars"] is None or (type(repo["stars"]) is int and repo["stars"] >= 0), "仓库 Star 读数无效")
    require(any(link["kind"] in {"official", "evidence"} and link["url"].lower() == url.lower()
                for link in entry["sources"]), "所列上游仓库缺少对应的公开来源")


def validate_manifest(batch):
    require(isinstance(batch, dict) and set(batch) == {"version", "date", "updated_at", "items"},
            "公开清单字段不匹配")
    require(isinstance(batch["date"], str), "清单日期须使用 YYYY-MM-DD 格式")
    day = date.fromisoformat(batch["date"])
    version = batch["version"]
    require(type(version) is int and version in {1, 2, 3, 4, 5, 6, 7} and timestamp(batch["updated_at"]).date() == day,
            "清单版本或日期不匹配")
    items = batch["items"]
    require(isinstance(items, list) and len(items) <= DAILY_TARGET, f"每期最多 {DAILY_TARGET} 条")
    ids = set()
    projects = set()
    media = {}
    for entry in items:
        fields = {"id", "title", "scope", "topic", "url", "body", "score", "original", "media"}
        if version >= 2:
            fields.add("sources")
        if version >= 4:
            fields.add("public_reason")
        if version >= 5:
            fields.add("showcase")
        if version >= 6:
            fields.add("repository")
        if version >= 7:
            fields.add("xhs")
            if isinstance(entry, dict) and "generation_prompt" in entry:
                fields.add("generation_prompt")
            # New v7 entries separate the publication link from the verified source.
            # Previously released v1–v7 archives remain readable and unmodified.
            if isinstance(entry, dict) and "publish_url" in entry:
                fields.add("publish_url")
        require(isinstance(entry, dict) and set(entry) == fields, "稿件字段不匹配")
        if version >= 4:
            validate_public_reason(entry["public_reason"])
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
        if "publish_url" in entry:
            publish_url = entry["publish_url"]
            require(isinstance(publish_url, str) and
                    (not publish_url or (publish_url == url and project_resource(publish_url))),
                    f"{event} 的发布链接不是已核实项目入口")
            validate_publish_body(entry["body"], publish_url)
            editorial_text(entry["title"])
        if url:
            require(https(url), f"{event} 的作品来源地址无效")
            if "publish_url" not in entry:
                require(body[-1] == url and any(line.strip() for line in body[:-1]),
                        f"{event} 的正文末行与官方直达地址不一致")
            if not entry["original"]:
                require(url not in projects, f"{event} 重复使用官方地址")
                projects.add(url)
        else:
            require(url == "" and entry["original"], f"{event} 缺少官方直达地址")
        if version >= 2:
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
        if version >= 6:
            validate_repository(entry)
        if version >= 7:
            xhs = validate_xhs(entry["xhs"])
            if "publish_url" in entry:
                editorial_text(xhs["title"])
                literal = (entry.get("generation_prompt") or {}).get("text")
                validate_publish_body(xhs["body"], entry["publish_url"], literal)
                if entry.get("repository") and not entry["original"]:
                    require(entry["publish_url"] == entry["repository"]["url"],
                            f"{event} 须保留已核实的主项目仓库")
            elif url:
                xhs_lines = xhs["body"].splitlines()
                require(xhs_lines[-1] == url and any(line.strip() for line in xhs_lines[:-1]),
                        f"{event} 的小红书正文末行须使用同一已核实的主链接")
        asset = entry["media"]
        if "generation_prompt" in entry:
            require(entry.get("showcase", {}).get("post"), "原始提示词须保留作品作者原帖")
            prompt = validate_prompt(entry["generation_prompt"], entry.get("showcase", {}).get("post"))
            require(entry["scope"] in {"ai", "art"} and not entry["original"] and isinstance(asset, dict)
                    and asset.get("type") in {"image", "video", "gif"} and asset.get("ai_generated") is True,
                    "原始提示词须配核实过的 AI 原始成图或成片")
            require(prompt["text"] in entry["xhs"]["body"],
                    "小红书正文须完整保留原始提示词，不能改写、翻译、缩短或调整空白")
            require(any(link["url"] == prompt["source_url"] for link in entry["sources"]),
                    "提示词须保留作者原帖或回复的公开来源")
        if version >= 5:
            from visual_review import validate_showcase
            validate_showcase(entry["showcase"], asset, entry["original"])
            if entry["showcase"]["observed_at"]:
                require(timestamp(entry["showcase"]["observed_at"]) <= timestamp(batch["updated_at"]),
                        "原帖浏览数观测晚于本期更新时间")
            if entry["showcase"]["kind"] != "analysis":
                validate_public_reason({"difference": entry["showcase"]["hook"], "takeaway": entry["public_reason"]["takeaway"]})
            post = entry["showcase"]["post"]
            if post:
                from media_identity import post_id
                require(any(post_id(source["url"]) == post_id(post) for source in entry["sources"]),
                        "原帖观测与公开来源不一致")
        if asset is None:
            continue
        require(isinstance(asset, dict), f"{event} 的附件无效")
        required = {"type", "path", "filename", "source", "sha256"}
        if version >= 7:
            required.add("ai_generated")
            require(type(asset.get("ai_generated")) is bool,
                    f"{event} 须明确记录实际媒体的 ai_generated 布尔值")
        field = companion_field(asset.get("type"))
        optional = {field} if field and version >= 3 else set()
        if version >= 3 and entry["original"] and asset.get("type") == "image":
            optional.add("original_figure")
        if "original_figure" in asset:
            require(asset["original_figure"] is True, f"{event} 的原创配图标记无效")
        require(required <= set(asset) <= required | optional, f"{event} 的附件字段不匹配")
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
        if field and field in asset:
            media[asset[field]] = companion_fingerprint(asset[field], field)
    return media


def verify_attachments(archive, media, staging):
    for name, expected in media.items():
        target = (staging / Path(name).name).open("wb") if staging else nullcontext()
        fingerprint = hashlib.sha256()
        with target as output, archive.open(name) as source:
            while chunk := source.read(1024 * 1024):
                fingerprint.update(chunk)
                if output is not None:
                    output.write(chunk)
        require(fingerprint.hexdigest() == expected, "附件和提交指纹不一致")


def validate_archive(path, site=None):
    with ZipFile(path) as archive:
        members = archive.infolist()
        require(len(members) <= 1 + DAILY_TARGET * 2 and sum(info.file_size for info in members) <= MAX_SITE_BYTES, "超出单期站点容量")
        names = {info.filename for info in members}
        require(len(names) == len(members) and MANIFEST in names, "压缩包缺少唯一清单")
        require(archive.getinfo(MANIFEST).file_size <= MAX_MANIFEST_BYTES, "清单超出大小限制")
        require(not any(info.is_dir() or stat.S_ISLNK(info.external_attr >> 16) for info in members),
                "压缩包不能包含目录或链接条目")
        raw = archive.read(MANIFEST)
        batch = json.loads(raw)
        media = validate_manifest(batch)
        require(names == {MANIFEST, *media}, "压缩包包含清单之外的文件，或缺少附件")
        if site is None:
            verify_attachments(archive, media, None)
        else:
            site.mkdir(parents=True, exist_ok=True)
            with tempfile.TemporaryDirectory(dir=site) as temporary:
                staging = Path(temporary)
                verify_attachments(archive, media, staging)
                pending_manifest = staging / "latest.json"
                pending_manifest.write_bytes(raw)
                if media:
                    (site / "media").mkdir(exist_ok=True)
                for name in media:
                    os.replace(staging / Path(name).name, site / name)
                manifest_path = site / MANIFEST
                manifest_path.parent.mkdir(parents=True, exist_ok=True)
                os.replace(pending_manifest, manifest_path)
    return batch


def collect_sources(source, candidate, repository=None):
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
    if repository and not any(link["url"].lower() == repository["url"].lower()
                              and link["kind"] in {"official", "evidence"} for link in links.values()):
        existing = next((u for u in links if u.lower() == repository["url"].lower()), None)
        if existing:
            links[existing]["kind"] = "evidence"
            links[existing]["label"] = "项目仓库"
        else:
            add("evidence", "项目仓库", repository["url"])
    post = candidate.get("post")
    add("discovery", "X 原帖（发现线索）" if post and post == candidate.get("discovered_from") else "X 代表帖", post)
    add("discovery", "发现出处", candidate.get("discovered_from"))
    return list(links.values())


def add_companion(workspace, review, media, paths):
    """Package the reviewed poster or original demo alongside the posting attachment."""
    field = companion_field(media["type"])
    for key in ("preview_video", "poster"):
        require(key == field or key not in review, "该附件类型不支持指定的预览素材")
    if not field or field not in review:
        return
    extra = review[field]
    require(isinstance(extra, dict) and set(extra) == {"file", "sha256", "source"}
            and extra["source"] == media["source"], "预览素材须有文件、指纹和相同的已核对来源")
    path = inside(workspace, extra["file"])
    sha = digest(path)
    name = f"media/{sha}{path.suffix.lower()}"
    require(sha == extra["sha256"] == companion_fingerprint(name, field), "预览素材与核验指纹不符")
    if field == "preview_video":
        result = subprocess.run(
            ["ffprobe", "-v", "error", "-count_frames", "-select_streams", "v:0", "-show_entries",
             "stream=codec_name,width,height,nb_read_frames:format=format_name", "-of", "json", str(path)],
            check=True, capture_output=True, timeout=120)
        info = json.loads(result.stdout)
        streams = info.get("streams") or []
        require(not result.stderr.strip() and streams and streams[0].get("codec_name") == "h264"
                and "mp4" in info["format"]["format_name"].split(",")
                and str(streams[0].get("nb_read_frames", "")).isdigit()
                and int(streams[0]["nb_read_frames"]) > 1, "原帖预览须为可解码的多帧 H.264 MP4")
    else:
        from PIL import Image
        with Image.open(path) as poster:
            require(poster.format == ("PNG" if path.suffix.lower() == ".png" else "JPEG")
                    and getattr(poster, "n_frames", 1) == 1, "视频封面须为单帧 PNG 或 JPEG")
            poster.verify()
    from media_identity import verify_poster_frame
    primary = paths[media["path"]]
    video, picture = (path, primary) if field == "preview_video" else (primary, path)
    verify_poster_frame(video, picture, review.get("frame_seconds"))
    media[field] = name
    paths[name] = path


def previous_items(archive, day):
    """Only the same-day, actually deployed release can supply unchanged carry-overs."""
    if archive is None:
        return {}
    from moderation import PUBLIC
    from urllib.request import Request, urlopen
    import time

    prior = validate_archive(archive)
    require(prior["date"] == day.isoformat(), "沿用稿件须来自当天已上线的同一期")
    request = Request(PUBLIC + "data/publication.json?verify=" + str(time.time_ns()),
                      headers={"Cache-Control": "no-cache", "User-Agent": "x-picks-visual-review"})
    with urlopen(request, timeout=25) as response:
        publication = json.load(response)
    require(publication.get("sha256") == digest(archive) and isinstance(publication.get("removed"), list),
            "沿用来源包与线上发布指纹不符，请先回读当天最近一次发布")
    return {item["id"]: item for item in prior["items"] if item["id"] not in publication["removed"]}


def read_selection(file, workspace, skill, rules=None, previous_archive=None, *, require_copy_review=False):
    sys.path.insert(0, str(skill / "scripts"))
    import noon
    import pool
    from art_selection_policy import configure_pool
    configure_pool(pool)
    from feedback_rules import WINDOW, priority
    from media_identity import check_source_match
    from visual_review import reviewed_showcase, rank

    spec = json.loads(file.read_text(encoding="utf-8-sig"))
    require(set(spec) == {"date", "updated_at", "items"}, "输入须提供日期、更新时间和指定稿件")
    now = datetime.now(BEIJING)
    day = date.fromisoformat(spec["date"])
    updated = timestamp(spec["updated_at"])
    require(day == now.date() == updated.date() and updated <= now, "只导出北京时间当天已备好的选题")
    if rules and now - timestamp(rules["as_of"]) > WINDOW:
        rules = None
    selected = spec["items"]
    require(isinstance(selected, list) and len(selected) <= DAILY_TARGET, f"每期最多 {DAILY_TARGET} 条")
    previous = previous_items(previous_archive, day)
    paths = {}
    items = []
    db_path = workspace / "发布记录.sqlite3"
    with closing(sqlite3.connect(db_path.as_uri() + "?mode=ro", uri=True)) as db:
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
            repository = project_repository(candidate)
            body = inside(workspace, source["text"]).read_text(encoding="utf-8-sig").strip()
            old_url = candidate["url"]
            candidate, body = preferred_project_link(source, candidate, body, modern=True)
            check_source_match(candidate, source)
            url = candidate["url"]
            verified_website = source.get("official_website") or candidate.get("official_website") or ""
            publish_url = (repository["url"] if repository and candidate.get("content_kind") != pool.ORIGINAL_KIND
                           else verified_website)
            known_links = (old_url, url, publish_url)
            body = with_project_link(body, publish_url, known=known_links)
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
                own_figure = review["media_kind"] == "original_figure"
                if own_figure:
                    from PIL import Image
                    require(candidate.get("content_kind") == pool.ORIGINAL_KIND and asset.suffix.lower() in
                            (".png", ".jpg", ".jpeg"), f"{event} 的原创实测图须来自原创稿")
                    with Image.open(asset) as figure:
                        require(figure.format == ("PNG" if asset.suffix.lower() == ".png" else "JPEG")
                                and getattr(figure, "n_frames", 1) == 1, "实测配图须为单帧 PNG 或 JPEG")
                        figure.verify()
                else:
                    noon.check_media(asset, review)
                name = f"media/{actual}{asset.suffix.lower()}"
                paths[name] = asset
                media = {"type": FORMAT[asset.suffix.lower()], "path": name, "filename": asset.name,
                         "source": review["media_url"], "sha256": actual}
                if own_figure:
                    media["original_figure"] = True
                companion = companion_field(media["type"])
                if companion and candidate.get(companion) is not None:
                    require(review.get(companion, candidate[companion]) == candidate[companion],
                            f"{event} 的预览素材与候选记录不一致")
                    review = {**review, companion: candidate[companion]}
                add_companion(workspace, review, media, paths)
            else:
                require(candidate.get("media_kind") == "text_only", f"{event} 缺少候选池指定的附件")
            entry = {"id": event, "title": source["title"], "scope": candidate["scope"],
                     "topic": candidate["topic"], "body": body, "url": url, "score": pool.score(candidate)[1],
                     "original": candidate.get("content_kind") == pool.ORIGINAL_KIND, "media": media,
                     "sources": collect_sources(source, candidate, repository), "public_reason": reviewed_reason(source, candidate)}
            entry["repository"] = repository
            if candidate.get("content_kind") == AI_ART_KIND or "generation_prompt" in candidate or "generation_prompt" in source:
                prompt = validate_prompt(candidate.get("generation_prompt"), candidate.get("post"))
                require("generation_prompt" not in source or source["generation_prompt"] == prompt,
                        f"{event} 的提示词与已核实候选原文不同，须先回读原帖重新核实")
                entry["generation_prompt"] = prompt
                if not any(link["url"] == prompt["source_url"] for link in entry["sources"]):
                    entry["sources"].append({"kind": "evidence", "label": "作者原始提示词", "url": prompt["source_url"]})
            prior = previous.get(event)
            if prior and "repository" not in prior:
                prior = {**prior, "repository": repository}
            entry = posting_entry(entry)
            prior = posting_entry(prior) if prior else None
            if prior:
                # Platform copy and disclosure are added after the original work/media audit.
                # Keep every previously reviewed field in the carry-over comparison.
                prior = {key: value for key, value in prior.items() if key != "xhs"}
                if prior.get("media") is not None:
                    prior["media"] = {key: value for key, value in prior["media"].items()
                                      if key != "ai_generated"}
            # Carry-over review compares the actual body as before; a changed body
            # still requires renewed visual/editorial review. The new metadata itself
            # is not part of an older audit.
            if prior:
                prior.pop("publish_url", None)
            entry["showcase"] = reviewed_showcase(source, candidate, entry, paths, prior)
            entry["publish_url"] = publish_url
            xhs = validate_xhs(source.get("xhs"))
            literal = (entry.get("generation_prompt") or {}).get("text")
            # Accept unlinked new copy and known reviewed sources from older workspaces.
            # Do not silently replace a different project URL in the supplied draft.
            xhs_tail = xhs["body"].rsplit("\n", 1)[-1].strip()
            if publish_url and repository and xhs_tail == old_url and old_url != publish_url:
                raise ValueError(f"{event} 的小红书正文末行须使用同一已核实的主链接")
            xhs["body"] = with_project_link(xhs["body"], publish_url,
                                            known=known_links, literal=literal)
            entry["xhs"] = validate_xhs(enrich_platform_tags(entry, xhs, "xhs"))
            review = source.get("copy_review")
            if require_copy_review or review is not None:
                require(isinstance(review, dict) and set(review) == {"source_url", "source_text", "anchors"},
                        f"{event} 缺少 copy_review 原文与核心事实核验，请先完整阅读来源再写稿")
                allowed = {candidate.get("post"), old_url, url, publish_url}
                require(isinstance(review["source_url"], str) and review["source_url"] in allowed
                        and (bool(review["source_url"]) or entry["original"]),
                        f"{event} 的原文核验地址与候选不一致")
                text = review["source_text"]
                require(isinstance(text, str) and len(text) <= 25000,
                        f"{event} 的原文核验文本无效")
                require(text.strip() or media is not None,
                        f"{event} 纯文本选题须有可核验的原文事实")
                # Literal prompts are excluded from the recommendation check.
                # Fact evidence remains in the private selection workspace.
                def editorial_body(value):
                    if publish_url:
                        value = value.removesuffix("\n\n" + publish_url)
                    return value.replace(literal, "", 1) if literal else value
                bodies = {"X": editorial_body(entry["body"]),
                          "小红书": editorial_body(entry["xhs"]["body"])}
                try:
                    validate_core_facts(text, review["anchors"], bodies)
                except ValueError as error:
                    raise ValueError(f"{event}: {error}") from error
            if media is not None:
                ai_generated = source["media"].get("ai_generated")
                require(type(ai_generated) is bool,
                        f"{event} 须核实附件并明确填写 media.ai_generated，不能按选题分类推断")
                media["ai_generated"] = ai_generated
            items.append(entry)
    def ranking(entry):
        return rank(entry, priority(entry, rules) if rules else entry["score"])

    require(not items or any(item["showcase"]["kind"] != "analysis" for item in items),
            "本期尚无通过视觉核验的作品")
    batch = {"version": 7, "date": day.isoformat(), "updated_at": spec["updated_at"],
             "items": sorted(items, key=ranking, reverse=True)}
    validate_manifest(batch)
    return batch, paths


def create_archive(path, batch, paths):
    require(sum(asset.stat().st_size for asset in paths.values()) <= MAX_SITE_BYTES - MAX_MANIFEST_BYTES,
            "本期素材过大，请用容量合适的合格作品替换后补足本期目标")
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
    build.add_argument("--previous-archive", type=Path, help="同日替换时沿用未改稿件；须与线上发布 SHA 一致")
    build.add_argument("--workspace", type=Path, default=Path(__file__).resolve().parents[2])
    build.add_argument("--skill", type=Path, default=Path.home() / ".codex/skills/lcl-x-dev-picks")
    verify = commands.add_parser("verify")
    verify.add_argument("archive", type=Path)
    verify.add_argument("--site", type=Path)
    args = parser.parse_args()
    try:
        if args.command == "build":
            rules = json.loads(args.rules.read_text(encoding="utf-8")) if args.rules else None
            batch, media = read_selection(args.selection, args.workspace.resolve(), args.skill.resolve(),
                                          rules, args.previous_archive, require_copy_review=True)
            create_archive(args.output, batch, media)
        else:
            batch = validate_archive(args.archive, args.site)
        print(json.dumps({"date": batch["date"], "updated_at": batch["updated_at"], "items": len(batch["items"])}))
    except (BadZipFile, KeyError, OSError, RuntimeError, ValueError, sqlite3.Error, subprocess.SubprocessError) as error:
        parser.exit(1, f"{error}\n")


if __name__ == "__main__":
    main()
