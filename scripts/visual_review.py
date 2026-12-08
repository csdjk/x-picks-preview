"""Review the actual image or demo before publishing and prepare X discovery links."""

import argparse
import json
import math
import subprocess
from datetime import date, datetime, timedelta
from pathlib import Path
from urllib.parse import urlencode, urlsplit

from media_identity import post_id

KINDS = {"gameplay", "artwork", "tech_demo", "ai_output"}
FIELDS = {"kind", "hook", "post", "views", "observed_at"}


def check(condition, message):
    if not condition:
        raise ValueError(message)


def clean_post(value):
    if not isinstance(value, str) or not post_id(value):
        return None
    parsed = urlsplit(value)
    if parsed.username or parsed.password or parsed.netloc.lower() not in {"x.com", "www.x.com", "twitter.com", "www.twitter.com"}:
        return None
    return parsed._replace(scheme="https", netloc="x.com", query="", fragment="").geturl()


def validate_showcase(showcase, media, original):
    check(isinstance(showcase, dict) and set(showcase) == FIELDS, "展示信息字段不完整")
    kind, hook = showcase["kind"], showcase["hook"]
    check(isinstance(kind, str) and kind in KINDS | {"analysis"}, "未知展示类型")
    check(isinstance(hook, str) and (hook == "" if kind == "analysis" else
          hook.isprintable() and hook == hook.strip() and 4 <= len(hook) <= 180), "请写明画面中可辨认的具体看点")
    if kind != "analysis":
        check(isinstance(media, dict) and media.get("type") in {"image", "video", "gif"}
              and (media["type"] != "video" or media.get("poster")), "精选须有作品实图或带代表帧的视频")
    post, views, measured = (showcase[k] for k in ("post", "views", "observed_at"))
    check(post is None or (not original and isinstance(post, str) and post == clean_post(post)), "浏览量须来自外部作品的 X 原帖")
    check((views is None) == (measured is None), "浏览数与读取时间须同时提供")
    if views is not None:
        check(type(views) is int and views >= 0 and post and isinstance(measured, str), "原帖浏览数或时间无效")
        check(datetime.fromisoformat(measured).utcoffset() is not None, "浏览数的读取时间须带时区")


def reviewed_showcase(source, candidate, entry, paths, previous):
    review = source.get("visual_review")
    if review is None:
        if previous and {k: v for k, v in previous.items() if k != "showcase"} == entry:
            return previous.get("showcase") or dict(kind="analysis", hook="", post=None, views=None, observed_at=None)
        raise ValueError("新稿须填 visual_review，无法将未发布或已改写内容当作沿用稿")
    check(isinstance(review, dict) and review.get("kind") in KINDS, "请选择作品画面或技术演示的展示类型")
    candidate_views = None if entry["original"] else candidate.get("views")
    measured = candidate.get("observed") if candidate_views is not None else None
    if candidate_views is not None and "views_observed" in candidate:
        measured = candidate["views_observed"]
        check(post_id(candidate.get("views_post")) and
              post_id(candidate["views_post"]) == post_id(candidate.get("post")),
              "单列的浏览采样须属于同一条 X 原帖")
        snapshot_time = datetime.fromisoformat(candidate["observed"])
        check(isinstance(measured, str), "浏览采样时间须带时区")
        view_time = datetime.fromisoformat(measured)
        check(view_time.utcoffset() is not None and snapshot_time.utcoffset() is not None
              and timedelta() <= snapshot_time - view_time <= timedelta(hours=24),
              "独立浏览采样须是该快照之前24小时内的实测")
    showcase = dict(kind=review["kind"], hook=review.get("hook"),
                    post=None if entry["original"] else clean_post(candidate.get("post")),
                    views=candidate_views, observed_at=measured)
    media = entry["media"]
    validate_showcase(showcase, media, entry["original"])
    from batch import validate_public_reason
    validate_public_reason({"difference": showcase["hook"], "takeaway": entry["public_reason"]["takeaway"]})
    if entry["original"] or review["kind"] == "tech_demo":
        proof = review.get("proof")
        check(isinstance(proof, str) and len(proof.strip()) >= 4, "请在 visual_review.proof 记录成品或操作中可见的技术变化")
    video = media.get("preview_video") or (media["path"] if media["type"] == "video" else None)
    if video:
        frames = review.get("frames")
        chosen = source["media"].get("frame_seconds")
        check(isinstance(frames, list) and 3 <= len(frames) <= 40 and
              all(type(n) in (float, int) and math.isfinite(n) and n >= 0 for n in frames) and
              len(set(frames)) >= 3 and chosen in frames, "请复看至少三个不同视频时刻，并在 frames 中包含代表帧秒数")
        check(max(frames) < duration(paths[video]), "复看的帧时刻超出视频时长")
    cover = media.get("poster") or media["path"]
    from PIL import Image
    with Image.open(paths[cover]) as frame:
        extrema = frame.convert("RGB").getextrema()
        check(any(high - low > 1 for low, high in extrema), "封面为单色帧，请选取作品可辨认的画面")
    return showcase


def rank(entry, editorial_score):
    showcase = entry["showcase"]
    views = showcase["views"] or 0
    # A tenfold increase in measured post views adds one point above 10k, up to three.
    reach = min(3, max(0, len(str(views)) - 4))
    return showcase["kind"] != "analysis", editorial_score + reach, editorial_score, views


def duration(video):
    process = subprocess.run(["ffprobe", "-v", "error", "-show_entries", "format=duration",
                              "-of", "default=nw=1:nk=1", str(video)], capture_output=True, check=True, timeout=30)
    value = float(process.stdout)
    check(math.isfinite(value) and value > 0, "视频时长无效")
    return value


def contact_sheet(video, output):
    import io
    from PIL import Image, ImageDraw, ImageOps
    check(video.resolve() != output.resolve(), "联系表路径与视频相同")
    length = duration(video)
    times = [round(length * fraction, 3) for fraction in (0.05, 0.25, 0.45, 0.65, 0.85)]
    sheet = Image.new("RGB", (3 * 384, 2 * 244), "#202124")
    draw = ImageDraw.Draw(sheet)
    for index, seconds in enumerate(times):
        ffmpeg = ["ffmpeg", "-nostdin", "-v", "error", "-ss", str(seconds), "-i", str(video), "-map", "0:v:0",
                  "-frames:v", "1", "-vf", "scale=384:216:force_original_aspect_ratio=decrease",
                  "-f", "image2pipe", "-c:v", "png", "pipe:1"]
        result = subprocess.run(ffmpeg, capture_output=True, check=True, timeout=60)
        with Image.open(io.BytesIO(result.stdout)) as frame:
            x, y = index % 3 * 384, index // 3 * 244
            shot = ImageOps.contain(frame.convert("RGB"), (384, 216))
            sheet.paste(shot, (x + (384 - shot.width) // 2, y + (216 - shot.height) // 2))
            draw.text((x + 12, y + 222), f"{seconds:g} s", fill="white")
    output.parent.mkdir(parents=True, exist_ok=True)
    sheet.save(output)
    return times


def discovery_links(day):
    """Find repositories on GitHub and demonstrations on X. Verify each lead at its source."""
    fresh = (day - timedelta(days=2)).isoformat()
    sources = {
        "游戏作品": "(#gamedev OR #indiedev OR #screenshotsaturday) filter:media",
        "游戏图形": "(shader OR Houdini OR UnrealEngine OR ゲーム制作) filter:media",
        "AI 生成成片": '("AI video" OR "video model" OR "生成動画" OR "AI动画") filter:media',
        "AI 交互与技术": '("world model" OR "real-time AI" OR "generative 3D" OR "interactive video") filter:media',
        "GitHub 项目发布与源码": 'url:github.com (release OR released OR "source code" OR 开源 OR 发布) filter:media',
        "开源作者实机演示": '("open source" OR GitHub OR 开源 OR OSS) (demo OR gameplay OR 实机 OR 演示 OR デモ) filter:media',
    }
    searches = {label: query + " since:" + fresh for label, query in sources.items()}
    for account in ("double_burger_2", "akella"):
        searches["近期 @" + account] = f"from:{account} filter:media since:{fresh}"
        searches["风格参考 @" + account] = f"from:{account} filter:media"
    links = {name: "https://x.com/search?" + urlencode({"q": query, "src": "typed_query"})
             for name, query in searches.items()}
    links["GitHub Trending 日榜"] = "https://github.com/trending?since=daily"
    links["GitHub Trending 周榜"] = "https://github.com/trending?since=weekly"
    return links


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    sheet = commands.add_parser("sheet", help="生成带时间码的五帧原片对照图")
    sheet.add_argument("video", type=Path)
    sheet.add_argument("-o", "--output", required=True, type=Path)
    search = commands.add_parser("discover", help="输出用于本期实地浏览的 X 热门搜索入口")
    search.add_argument("--date", type=date.fromisoformat)
    args = parser.parse_args()
    if args.command == "sheet":
        result = contact_sheet(args.video, args.output)
    else:
        from batch import BEIJING
        result = discovery_links(args.date or datetime.now(BEIJING).date())
    print(json.dumps(result, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
