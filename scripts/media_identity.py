"""Validate the link between an external pick, its representative X post and the selected media."""

import io
import math
import re
import subprocess
import unicodedata
from urllib.parse import urlsplit


def post_id(value):
    if not isinstance(value, str):
        return None
    try:
        url = urlsplit(value)
        if url.scheme != "https" or url.hostname not in {"x.com", "www.x.com", "twitter.com", "www.twitter.com"}:
            return None
    except ValueError:
        return None
    match = re.fullmatch(r"/(?:[\w]+/status|i/web/status)/([0-9]+)(?:/(?:photo|video)/[0-9]+)?/?", url.path)
    return match[1] if match else None


def work_name(value):
    if not isinstance(value, str):
        return ""
    return " ".join(unicodedata.normalize("NFKC", value).casefold().split())


def verify_poster_frame(video, poster, seconds):
    """Compare the submitted full-frame artwork with the recorded moment of the source video."""
    from PIL import Image, ImageChops, ImageOps, ImageStat

    if type(seconds) not in (float, int) or not math.isfinite(seconds) or seconds < 0:
        raise ValueError("请用 media.frame_seconds 标注封面在原片中的秒数。")
    result = subprocess.run(
        ["ffmpeg", "-nostdin", "-v", "error", "-ss", str(seconds), "-i", str(video), "-map", "0:v:0",
         "-frames:v", "1", "-f", "image2pipe", "-c:v", "png", "pipe:1"],
        capture_output=True, check=True, timeout=90)
    if not result.stdout:
        raise ValueError("指定时刻未解码到原片画面，请核对封面时间。")
    with Image.open(io.BytesIO(result.stdout)) as frame, Image.open(poster) as picture:
        picture = ImageOps.exif_transpose(picture)
        if abs(frame.width * picture.height / (frame.height * picture.width) - 1) > 0.015:
            raise ValueError("封面和原片宽高比不同，请保留原画幅。")
        def thumbnail(image):
            return image.convert("RGB").resize((96, 96), Image.Resampling.LANCZOS)
        difference = ImageStat.Stat(ImageChops.difference(thumbnail(frame), thumbnail(picture)))
        if max(difference.mean) > 6 or max(difference.rms) > 14:
            raise ValueError("封面与标注时刻的原片画面不符，请重新从原片取帧。")


def check_source_match(candidate, source):
    """Check reviewed evidence before building. Existing exported archives remain independently readable."""
    if candidate.get("content_kind") == "original_summary":
        return
    event = source.get("event") or candidate.get("event", "")
    match = source.get("work_match", candidate.get("work_match"))
    if not isinstance(match, dict):
        raise ValueError(f"{event} 缺少 work_match，请回读代表帖和具体作品页后补充来源核对。")

    representative = post_id(candidate.get("post"))
    if not representative or post_id(match.get("post")) != representative:
        raise ValueError(f"{event} 核对记录与候选池的 X 代表帖不一致。")
    if not match.get("work_url") or match["work_url"] != candidate.get("url"):
        raise ValueError(f"{event} 核对记录与稿件的具体作品页不一致。")

    work_page = urlsplit(match["work_url"])
    if work_page.hostname in {"00gamedevs.com", "www.00gamedevs.com"} and work_page.path.rstrip("/") in {"", "/en", "/zh"}:
        raise ValueError(f"{event} 请使用 00GameDevs 的具体作品页。")

    post_work = work_name(match.get("post_work"))
    if not post_work or post_work != work_name(match.get("page_work")):
        raise ValueError(f"{event} 代表帖与作品页所指的作品不一致或尚未核实。")
    if not isinstance(match.get("basis"), str) or not match["basis"].strip():
        raise ValueError(f"{event} 请记录能在原帖和作品页回读的同一作品证据。")

    media = source.get("media") or {}
    if not isinstance(media, dict):
        raise ValueError(f"{event} 附件质检记录格式无效。")
    preview = media.get("preview_video", candidate.get("preview_video")) if media else None
    preview_is_post = isinstance(preview, dict) and post_id(preview.get("source")) == representative
    attachment_is_post = (media.get("media_kind") in {"official_video", "third_party_video"}
                          and post_id(media.get("media_url")) == representative)
    if original_id := post_id(media.get("media_url")):
        if original_id != representative:
            raise ValueError(f"{event} 附件指向另一条 X 帖。")
    choice = match.get("post_video")
    if choice == "preview" and preview_is_post:
        return
    if choice == "attached" and attachment_is_post:
        return
    if choice in ("none", "unavailable") and not (preview_is_post or attachment_is_post):
        if choice == "none" or (isinstance(match.get("video_reason"), str) and match["video_reason"].strip()):
            return
    raise ValueError(f"{event} 原帖视频核对结果与附件不一致。请核对本帖视频来源、预览用途或无法取得的原因。")
