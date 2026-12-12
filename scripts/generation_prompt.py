"""Preserve an author's original generation prompt without editorial normalization."""
import hashlib
import re
from urllib.parse import urlsplit

AI_ART_KIND = "ai_art_prompt"
PROMPT_FIELDS = {"text", "source_url", "author", "language", "sha256"}


def prompt_digest(text):
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def post_author(value):
    if not isinstance(value, str):
        return None
    try:
        url = urlsplit(value)
    except ValueError:
        return None
    if (url.scheme != "https" or url.netloc.lower() not in {"x.com", "twitter.com"}
            or url.query or url.fragment):
        return None
    match = re.fullmatch(r"/([A-Za-z0-9_]{1,15})/status/[0-9]+/?", url.path)
    return match[1] if match else None


def validate_prompt(value, artwork_post=None):
    """Validate and copy metadata; keep text, Unicode and line endings exactly."""
    if not isinstance(value, dict) or set(value) != PROMPT_FIELDS:
        raise ValueError("原始提示词须含 text、source_url、author、language、sha256")
    text = value["text"]
    if not isinstance(text, str) or not text.strip() or len(text) > 20000 or re.search(r"[\x00-\x08\x0b\x0c\x0e-\x1f]", text):
        raise ValueError("原始提示词为空、过长或包含无效字符")
    if value["sha256"] != prompt_digest(text):
        raise ValueError("原始提示词指纹不符，请恢复作者原文，不能改写或规范化空白")
    author = value["author"]
    source_author = post_author(value["source_url"])
    if not isinstance(author, str) or not re.fullmatch(r"[A-Za-z0-9_]{1,15}", author) or not source_author or source_author.casefold() != author.casefold():
        raise ValueError("提示词来源须为署名作者的原帖或回复直链")
    if artwork_post is not None:
        owner = post_author(artwork_post)
        if not owner or owner.casefold() != author.casefold():
            raise ValueError("提示词回复与作品原帖须来自同一作者")
    language = value["language"]
    if not isinstance(language, str) or len(language) > 63 or not re.fullmatch(r"[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*", language):
        raise ValueError("提示词须记录原文语言，无法确认时填 und")
    return dict(value)


def art_prompt_block(item):
    """The art pathway still requires original AI media and direct evidence."""
    if item.get("content_kind") != AI_ART_KIND:
        return ""
    if not post_author(item.get("post")):
        return "AI 艺术提示词须记录作品作者的 X 原帖"
    try:
        validate_prompt(item.get("generation_prompt"), item.get("post"))
    except ValueError as error:
        return str(error)
    if item.get("scope") not in {"ai", "art"} or item.get("ai_generated") is not True:
        return "AI 艺术提示词选题须核实作品生成来源并标记 ai_generated=true"
    if item.get("media_kind") not in {"official_screenshot", "official_video"} or not re.fullmatch(r"[0-9a-f]{64}", str(item.get("sha256", ""))):
        return "AI 艺术提示词选题须保存作者原始成图或成片和媒体指纹"
    if item.get("quality", {}).get("evidence_level") not in {"demonstrated", "comparison"}:
        return "AI 艺术提示词须有作者作品与原始提示词的直接对应证据"
    return ""


def art_prompt_interest(item):
    """Recognize collectible prompt art without assuming a follower count."""
    if item.get("content_kind") != AI_ART_KIND or art_prompt_block(item):
        return False
    values = [item.get(key) for key in ("views", "likes", "bookmarks")]
    if any(type(value) is not int or value < 0 for value in values):
        return False
    views, likes, bookmarks = values
    return views >= 3000 and likes >= 50 and likes / views >= 0.01 and bookmarks >= 10 and bookmarks / views >= 0.002
