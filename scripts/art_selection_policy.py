"""Project-owned visual-art extension to the installed X selection pool.

The host and the isolated research copy apply the same rules. Existing
game/AI/GitHub quality gates are unchanged. Channel provenance is a discovery
signal, never a substitute for verified author, media and editorial evidence.
"""
import re
from generation_prompt import post_author


def art_scope_block(item):
    if item.get("scope") != "art":
        return ""
    if item.get("content_kind") not in {"artwork", "ai_art_prompt"}:
        return "艺术选题须为独立作品或作者原始提示词分享"
    if not post_author(item.get("post")):
        return "艺术选题须记录作者原帖"
    if item.get("media_kind") not in {"official_screenshot", "official_video"}:
        return "艺术选题须保留作者原图或原片"
    if not re.fullmatch(r"[0-9a-f]{64}", str(item.get("sha256", ""))):
        return "艺术选题缺原始素材指纹"
    if type(item.get("ai_generated")) is not bool:
        return "艺术作品须核实 AI 生成标记"
    return ""


def art_visual_interest(item):
    if item.get("scope") != "art" or art_scope_block(item):
        return False
    quality = item.get("quality")
    return (isinstance(quality, dict)
            and quality.get("evidence_level") in {"demonstrated", "comparison"}
            and quality.get("kind") == "substantive"
            and type(quality.get("appeal")) is int and quality["appeal"] >= 8)


def configure_pool(pool):
    """Apply the visual-art path without editing the shared installed skill."""
    if getattr(pool, "_xpicks_art_policy", False) is True:
        return
    scope = getattr(pool, "topic_scope_block", None)
    interest = getattr(pool, "art_prompt_interest", None)
    if not callable(scope) or not callable(interest):
        return
    def topic_scope_block(item, at):
        return art_scope_block(item) if item.get("scope") == "art" else scope(item, at)
    def art_prompt_interest(item):
        # Visual merit is accepted for art even when reach is low. All
        # original source, recency, score, evidence and dedup checks still run.
        return art_visual_interest(item) or interest(item)
    pool.topic_scope_block = topic_scope_block
    pool.art_prompt_interest = art_prompt_interest
    pool._xpicks_art_policy = True
