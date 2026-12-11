"""Platform-specific copy with conservative defaults for historical editions."""
import re
from urllib.parse import urlsplit
from copy_policy import without_social_source_links

PLATFORM_ORDER = ("x", "xhs", "douyin", "kuaishou", "bilibili", "channels")
PLATFORM_NAMES = {"x": "X", "xhs": "小红书", "douyin": "抖音", "kuaishou": "快手", "bilibili": "B站", "channels": "视频号"}
PLATFORM_LIMITS = {
    "x": {"title": 0, "body": 2500, "tags": 0},
    "xhs": {"title": 20, "body": 1000, "tags": 5},
    "douyin": {"title": 30, "body": 1000, "tags": 5},
    "kuaishou": {"title": 30, "body": 500, "tags": 5, "body_includes_title": True},
    "bilibili": {"title": 80, "body": 2000, "tags": 10, "min_tags": 1, "body_excludes_tags": True},
    "channels": {"title": 16, "body": 1000, "tags": 5, "min_title": 6, "title_alphanumeric": True},
}

# Editorial titles for the currently published edition; new editions supply xhs in their selection.
TITLES = {
 "kuruma-kobo-assembly-drive-dec07":"拼完这台跑车，真的能开出去！",
 "google-nanobanana3-lamp-relighting-dec08":"拖动一盏灯，整张图的光跟着变！",
 "bigdream-niagara-ai-fire-tornado-dec07":"火龙卷散了，地上的余烬还在烧！",
 "salesforce-blip3d-chair-pbr-dec07":"一张椅子照片，直接变成3D模型！",
 "dmitri-pixel-aquarium-threejs-dec07":"这缸像素珊瑚，鱼竟然游到缸外！",
 "xikhar-blight-tripo-assets-browser-dec08":"AI做的Boss，已经能点开打了！",
 "paguon-icy-convenience-store-slide-dec07":"路障就在眼前，脚底下却是冰！",
 "yywaniwani-pear-surgery-dec08":"给一颗会说话的梨做手术？！",
 "virtualmethod-shader-only-materials-dec07":"软团和水花，竟然用同一套着色器！",
 "pokapokagames-punch-stone-sphere-dec07":"把石头捶圆，竟然也能做成游戏！",
 "hybrid-stratagem-lost-critical-cutins-dec07":"只掉21点血，暴击却快劈开屏幕！",
 "furukawakei-pan-flip-pancakes-dec08":"饼翻过来了，锅还没接住！",
 "chirovisuals-kindle-diorama-storm-dec07":"等一道闪电，这座小岛全亮了！",
 "mangoleaf-winter-whiskers-snow-to-steam-dec08":"铲掉的雪，竟然拿去给小镇供暖！",
 "rody-mechanical-snake-procedural-visual-dec08":"慢半拍，机械蛇突然像活了！",
 "brian-3d-radiance-cascades-world-dec08":"角色身上的蓝光，照到了脚下石板！",
 "octorain-deferred-cuts-geometric-dec08":"砍了半天没事，收刀时全裂开！",
 "clust-pcshop-fever-build-and-deliver-dec07":"这家电脑店，真的用大炮发货！",
 "solana-bandit-shallow-water-forest-dec07":"岩缝下面，竟然还藏着一道瀑布！",
 "k2wanko-3dreversi-stacked-cubes-dec07":"黑白棋往天上叠，背后还藏着棋格！",
}

def length(text):
    return len(text.encode("utf-16-le")) // 2

def short_title(entry):
    title = entry["title"].strip()
    if length(title) <= 20:
        return title
    for part in re.split(r"[，。！？：,!?;；]", title):
        part = part.strip()
        if 5 <= length(part) <= 20:
            return part
    # Compatibility for an old, unsegmented title. The editable preview exposes the result.
    out = ""
    for char in title:
        if length(out + char) > 19:
            break
        out += char
    return out + "…"

def validate_xhs(value):
    if not isinstance(value, dict) or set(value) != {"title", "body", "tags"}:
        raise ValueError("小红书文案须含标题、正文和话题。")
    title, body, tags = value["title"], value["body"], value["tags"]
    if not isinstance(title, str) or not title.strip() or "\n" in title or length(title) > 20:
        raise ValueError("小红书标题请控制在20字以内。")
    if not isinstance(body, str) or not body.strip() or "\x00" in body:
        raise ValueError("请填写小红书正文。")
    if not isinstance(tags, list) or len(tags) > 5:
        raise ValueError("小红书话题最多5个，且不能重复。")
    if any(not isinstance(tag, str) or not re.fullmatch(r"[\w\u3400-\u9fff-]{1,20}", tag) for tag in tags) or len(set(tags)) != len(tags):
        raise ValueError("话题只填写名称，不含井号、空格或链接。")
    rendered = body + ("\n\n" + " ".join("#" + tag for tag in tags) if tags else "")
    if length(rendered) > 1000:
        raise ValueError("小红书正文和话题合计请控制在1000字以内。")
    return {"title": title.strip(), "body": body, "tags": list(tags)}

def xhs_copy(entry, supplied=None):
    value = supplied if supplied is not None else entry.get("xhs")
    if value is not None:
        return validate_xhs(clean_part(value, entry))
    tags = ["AI", "创作工具", "技术分享"] if entry["scope"] == "ai" else ["游戏开发", "独立游戏", "游戏设计"]
    if entry.get("repository"):
        tags = [tags[0], "开源项目", "技术分享"]
    return validate_xhs({"title": TITLES.get(entry["id"]) or short_title(entry),
                         "body": without_social_source_links(entry["body"], prompt_literal(entry)), "tags": tags})

def source_credit(entry):
    media, showcase = entry.get("media") or {}, entry.get("showcase") or {}
    def web_url(value):
        if not isinstance(value, str) or re.search(r"[\x00-\x20]", value):
            return ""
        try:
            url = urlsplit(value)
            return value if url.scheme in {"http", "https"} and url.hostname and not url.username and not url.password else ""
        except ValueError:
            return ""
    source = web_url(media.get("source")) or web_url(showcase.get("post")) or web_url(entry.get("url"))
    author = ""
    post = web_url(showcase.get("post")) or source
    if post:
        url = urlsplit(post)
        match = re.fullmatch(r"/([A-Za-z0-9_]{1,15})/status/\d+/?", url.path)
        if url.hostname in {"x.com", "www.x.com", "twitter.com", "www.twitter.com"} and match:
            author = "@" + match[1]
    return {"source_url": source, "source_author": author, "original": False}


def fit_title(text, limit):
    text = re.sub(r"\s+", " ", text).strip()
    if length(text) <= limit:
        return text
    simpler = re.sub(r"竟然|居然|直接|真的|原来|突然", "", text)
    if length(simpler) <= limit:
        return simpler
    for part in re.split(r"[，。！？：,!?;；]", simpler):
        if 5 <= length(part.strip()) <= limit:
            return part.strip()
    result = ""
    for char in simpler:
        if length(result + char) > limit - 1:
            break
        result += char
    return result + "…"


def channels_title(text):
    clean = "".join(char for char in text if char.isalnum())
    if length(clean) > 16:
        clean = re.sub(r"竟然|居然|直接|真的|原来|突然", "", clean)
    if length(clean) < 6:
        clean += "作品效果演示"
    result = ""
    for char in clean:
        if length(result + char) > 16:
            break
        result += char
    return result


def validate_video_copy(value, platform):
    if platform not in PLATFORM_ORDER[2:]:
        raise ValueError("未知的发布平台。")
    name, limits = PLATFORM_NAMES[platform], PLATFORM_LIMITS[platform]
    if not isinstance(value, dict) or set(value) != {"title", "body", "tags"}:
        raise ValueError(name + "文案须含标题、正文和话题。")
    title, body, tags = value["title"], value["body"], value["tags"]
    if not isinstance(title, str) or not title.strip() or re.search(r"[\x00-\x1f]", title) or length(title) > limits["title"]:
        raise ValueError(f"{name}标题请控制在{limits['title']}字以内。")
    if platform == "channels" and (length(title.strip()) < 6 or not title.strip().isalnum()):
        raise ValueError("视频号短标题请填写6到16字，只使用文字和数字。")
    if not isinstance(body, str) or not body.strip() or "\x00" in body:
        raise ValueError("请填写" + name + "正文。")
    if platform == "bilibili" and tags == []:
        raise ValueError("请为B站填写至少1个标签。")
    if not isinstance(tags, list) or len(tags) > limits["tags"]:
        raise ValueError(f"{name}话题最多{limits['tags']}个。")
    if any(not isinstance(tag, str) or not re.fullmatch(r"[\w\u3400-\u9fff-]{1,20}", tag) or length(tag) > 20 for tag in tags) or len(set(tags)) != len(tags):
        raise ValueError("话题只填写名称，不含井号、空格或链接。")
    rendered = body
    if platform == "kuaishou" and body.splitlines()[0].strip() != title.strip():
        rendered = title + "\n\n" + body
    if tags and platform != "bilibili":
        rendered += "\n\n" + " ".join("#" + tag for tag in tags)
    if length(rendered) > limits["body"]:
        raise ValueError(f"{name}正文和话题请控制在{limits['body']}字以内。")
    return {"title": title.strip(), "body": body.strip(), "tags": list(tags)}


def prompt_literal(entry):
    prompt = (entry or {}).get("generation_prompt")
    return prompt.get("text") if isinstance(prompt, dict) else None


def clean_part(part, entry=None):
    if not isinstance(part, dict) or not isinstance(part.get("body"), str):
        return part
    return {**part, "body": without_social_source_links(part["body"], prompt_literal(entry))}


def video_copy(entry, platform):
    supplied = (entry.get("platform_copy") or {}).get(platform)
    if supplied is not None:
        return validate_video_copy(clean_part(supplied, entry), platform)
    base = xhs_copy(entry)
    title = (channels_title(base["title"]) if platform == "channels" else
             fit_title(entry["title"] if platform == "bilibili" else base["title"], PLATFORM_LIMITS[platform]["title"]))
    tags = list(base["tags"])[:PLATFORM_LIMITS[platform]["tags"]]
    if platform == "bilibili" and not tags:
        tags = ["AI" if entry.get("scope") == "ai" else "游戏开发"]
    if "publish_url" in entry:
        # The reviewed X copy already contains the complete core facts. Reuse
        # the full short copy instead of cutting an arbitrary third paragraph.
        # Bilibili can use the longer reviewed XHS draft when it fits.
        body = base["body"] if platform == "bilibili" else without_social_source_links(entry["body"], prompt_literal(entry))
        part = {"title": title, "body": body, "tags": tags}
        try:
            return validate_video_copy(part, platform)
        except ValueError:
            return validate_video_copy({**part, "body": without_social_source_links(entry["body"], prompt_literal(entry))}, platform)
    credit = source_credit(entry)
    repository = entry.get("repository")
    main_url = repository.get("url") if isinstance(repository, dict) else repository if isinstance(repository, str) else None
    main_url = without_social_source_links(main_url or entry.get("url") or "")
    paragraphs = [value.strip() for value in re.split(r"\n\s*\n", base["body"]) if value.strip()]
    if not main_url:
        main_url = next((value for value in reversed(paragraphs) if re.fullmatch(r"https?://\S+", value)), None)
    body_lines = []
    for paragraph in paragraphs:
        kept = [line for line in paragraph.splitlines() if not re.fullmatch(r"https?://\S+", line.strip())]
        if kept:
            body_lines.append("\n".join(kept))
    if platform in {"douyin", "kuaishou", "channels"}:
        body_lines = body_lines[:3]
    attribution = []
    if credit["source_author"]:
        attribution.append("原作者：" + credit["source_author"])
    if credit["source_url"] and credit["source_url"] != main_url:
        source_link = without_social_source_links(credit["source_url"])
        if source_link:
            attribution.append("素材来源：" + source_link)
    tail = "\n".join(attribution)
    if main_url:
        tail = (tail + "\n\n" if tail else "") + main_url
    suffix = "\n\n" + tail if tail else ""
    topics = "\n\n" + " ".join("#" + tag for tag in tags) if tags and platform != "bilibili" else ""
    prefix = title + "\n\n" if platform == "kuaishou" else ""
    budget = PLATFORM_LIMITS[platform]["body"] - length(prefix + suffix + topics)
    if budget <= 0:
        raise ValueError(PLATFORM_NAMES[platform] + "来源信息过长，请精简后重试。")
    kept = []
    for paragraph in body_lines or [base["title"]]:
        candidate = "\n\n".join(kept + [paragraph])
        if length(candidate) <= budget:
            kept.append(paragraph)
            continue
        for sentence in re.findall(r"[^。！？!?\n]+[。！？!?]?", paragraph):
            candidate = "\n\n".join(kept + [sentence.strip()])
            if length(candidate) <= budget:
                kept.append(sentence.strip())
            else:
                break
        break
    if not kept:
        kept = [fit_title(base["title"], budget)]
    return validate_video_copy({"title": title, "body": "\n\n".join(kept) + suffix, "tags": tags}, platform)


def default_copy(entry, platforms=("x", "xhs")):
    result = {}
    for platform in platforms:
        if platform not in PLATFORM_ORDER:
            raise ValueError("未知的发布平台。")
        result[platform] = ({"body": without_social_source_links(entry["body"], prompt_literal(entry))} if platform == "x" else xhs_copy(entry)
                            if platform == "xhs" else video_copy(entry, platform))
    return result


def validate_copy(value, platforms, entry=None):
    if not isinstance(value, dict) or set(value) - set(PLATFORM_ORDER):
        raise ValueError("发布文案格式无效。")
    result = {}
    for platform in platforms:
        part = clean_part(value.get(platform), entry)
        if platform == "xhs":
            result[platform] = validate_xhs(part)
        elif platform in PLATFORM_ORDER[2:]:
            result[platform] = validate_video_copy(part, platform)
        elif platform != "x":
            raise ValueError("未知的发布平台。")
        elif not isinstance(part, dict) or set(part) != {"body"} or not isinstance(part["body"], str) or not part["body"].strip() or len(part["body"]) > 2500 or "\x00" in part["body"]:
            raise ValueError("X 正文为空或过长。")
        else:
            result[platform] = {"body": part["body"].strip()}
    return result
