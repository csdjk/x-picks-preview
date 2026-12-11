"""Platform-specific copy with conservative defaults for historical editions."""
import re
import unicodedata
from urllib.parse import urlsplit
from copy_policy import without_social_source_links, without_x_hashtags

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


# Content-grounded discovery topics, not a claimed live trending ranking.
# ASCII boundaries avoid matching AI in "chair", GTA in "gtag", etc.
_TOPIC_RULES = (
    ("ChatGPT", r"(?<![a-z0-9])chatgpt(?![a-z0-9])"),
    ("GPT", r"(?<![a-z0-9])(?:chatgpt|gpt)(?=$|[^a-z0-9]|[0-9])"),
    ("GTA", r"(?<![a-z0-9])gta(?:[ -]?[456]|[ -]?[ivx]+)?(?![a-z0-9])|侠盗猎车手"),
    ("Claude", r"(?<![a-z0-9])claude(?![a-z0-9])"),
    ("Gemini", r"(?<![a-z0-9])gemini(?![a-z0-9])"),
    ("Codex", r"(?<![a-z0-9])codex(?![a-z0-9])"),
    ("Copilot", r"(?<![a-z0-9])copilot(?![a-z0-9])"),
    ("OpenAI", r"(?<![a-z0-9])openai(?![a-z0-9])"),
    ("NanoBanana", r"nano\s*banana"),
    ("Sora", r"(?<![a-z0-9])sora(?![a-z0-9])"),
    ("DeepSeek", r"(?<![a-z0-9])deepseek(?![a-z0-9])|深度求索"),
    ("Qwen", r"(?<![a-z0-9])qwen(?![a-z0-9])|通义千问"),
    ("Midjourney", r"(?<![a-z0-9])midjourney(?![a-z0-9])"),
    ("StableDiffusion", r"stable[ -]?diffusion|(?<![a-z0-9])sdxl(?![a-z0-9])"),
    ("ComfyUI", r"(?<![a-z0-9])comfyui(?![a-z0-9])"),
    ("Unity", r"(?<![a-z0-9])unity(?![a-z0-9])"),
    ("UnrealEngine", r"unreal\s*engine|(?<![a-z0-9])ue[45](?![a-z0-9])|虚幻引擎"),
    ("Godot", r"(?<![a-z0-9])godot(?![a-z0-9])"),
    ("Threejs", r"(?<![a-z0-9])three[. ]?js(?![a-z0-9])"),
    ("Blender", r"(?<![a-z0-9])blender(?![a-z0-9])"),
    ("Steam", r"(?<![a-z0-9])steam(?![a-z0-9])"),
    ("Minecraft", r"(?<![a-z0-9])minecraft(?![a-z0-9])|我的世界"),
    ("原神", r"原神|genshin\s*impact"),
    ("Roblox", r"(?<![a-z0-9])roblox(?![a-z0-9])"),
    ("AI编程", r"ai\s*编程|ai\s*coding|vibe\s*coding|氛围编程|ai\s*写代码|ai\s*开发|智能编程"),
    ("AI绘画", r"ai\s*(?:绘画|生图|生成图片|艺术|插画)|文生图|图生图|text.to.image"),
    ("AI视频", r"ai\s*(?:视频|生成视频)|文生视频|图生视频|text.to.video|image.to.video"),
    ("大模型", r"大模型|语言模型|(?<![a-z0-9])llm[s]?(?![a-z0-9])|large language model"),
    ("智能体", r"智能体|(?<![a-z0-9])ai\s*agents?(?![a-z0-9])|agentic"),
    ("代码可视化", r"代码可视化|代码结构图|code\s*visualization"),
    ("OCR", r"(?<![a-z0-9])ocr(?:ia)?(?![a-z0-9])|文字识别|文档识别"),
    ("图像生成", r"图像生成|生成图像|图像风格|图像模型|image generation"),
    ("视频生成", r"视频生成|生成视频|视频模型|video generation"),
    ("三维重建", r"三维重建|3d\s*重建|3d reconstruction|视觉重建|视频重建"),
    ("科研可视化", r"科研可视化|科学研究.{0,8}可视化|数据可视化|scientific visualization"),
    ("游戏开发", r"游戏开发|游戏引擎|game\s*dev|game\s*engine|游戏原型|游戏制作"),
    ("独立游戏", r"独立游戏|(?<![a-z0-9])indie\s*games?(?![a-z0-9])"),
    ("游戏设计", r"游戏设计|关卡设计|game\s*design|level\s*design"),
    ("游戏美术", r"游戏美术|游戏场景|game\s*art|game\s*environment"),
    ("开放世界", r"开放世界|open.world"),
    ("Shader", r"(?<![a-z0-9])shaders?(?![a-z0-9])|着色器|材质渲染"),
    ("实时渲染", r"实时渲染|图形渲染|real.time render|ray tracing|光线追踪"),
    ("游戏特效", r"游戏特效|粒子特效|(?<![a-z0-9])vfx(?![a-z0-9])"),
    ("3D建模", r"3d\s*(?:建模|模型|资产)|三维建模|3d\s*model|3d\s*asset"),
    ("程序化生成", r"程序化生成|procedural generation|(?<![a-z0-9])pcg(?![a-z0-9])"),
    ("像素艺术", r"像素艺术|像素风|pixel\s*art"),
    ("UI设计", r"ui\s*(?:设计|界面|动效)|用户界面|ui\s*design|ux\s*design"),
    ("动效设计", r"交互动效|动效设计|微交互|motion design|micro.interaction"),
    ("效率工具", r"效率工具|自动化工具|办公自动化|productivity\s*tool"),
    ("开源项目", r"开源|open.source"),
)
_TOPIC_RULES = tuple((tag,re.compile(pattern,re.I)) for tag,pattern in _TOPIC_RULES)
_AI = {"ChatGPT","GPT","Claude","Gemini","Codex","DeepSeek","Qwen","Midjourney",
       "StableDiffusion","ComfyUI","AI编程","AI绘画","AI视频","大模型","智能体","Copilot","OpenAI","NanoBanana","Sora"}
_GAMES = {"GTA","Unity","UnrealEngine","Godot","Steam","Minecraft","原神",
          "游戏开发","独立游戏","游戏设计","开放世界","游戏特效","游戏美术","Roblox"}
_DEV = {"Unity","UnrealEngine","Godot","Threejs","Shader","实时渲染",
        "游戏特效","程序化生成","游戏开发","游戏设计"}
_GENERIC = {"AI","人工智能","游戏","游戏开发","游戏设计","独立游戏",
            "开源项目","GitHub","技术分享","创作工具"}

def tag_key(value):
    return unicodedata.normalize("NFKC", value).casefold()

def _topic_text(entry, part):
    literal = (entry.get("generation_prompt") or {}).get("text")
    values = [entry.get("title"),entry.get("topic"),entry.get("body"),part.get("title"),part.get("body")]
    text = "\n".join(v for v in values if isinstance(v,str))
    if isinstance(literal,str) and literal:
        text = text.replace(literal,"")
    text = re.sub(r"https?://[^\s<>\"']+","",text)
    return tag_key(text)

def recommended_tags(entry, part, platform):
    """Defaults only: never modify a user's approved copy or publication receipt."""
    if platform == "x":
        return []
    text = _topic_text(entry,part)
    found = [tag for tag,pattern in _TOPIC_RULES if pattern.search(text)]
    detected = set(found)
    ai = entry.get("scope") == "ai" or bool(detected & _AI) or bool(re.search(r"(?<![a-z0-9])ai(?![a-z0-9])|人工智能|机器学习",text))
    game = entry.get("scope") == "game" or bool(detected & _GAMES) or bool(re.search(r"游戏|(?<![a-z0-9])games?(?![a-z0-9])",text))
    repo = bool(entry.get("repository")) or entry.get("scope") == "github" or "开源项目" in detected
    dev = bool(detected & _DEV) or (game and repo) or bool(re.search(r"游戏开发|代码|编程|开发者|shader",text))
    candidates, seen = [], set()
    def add(tag):
        if not isinstance(tag,str) or not re.fullmatch(r"[\w\u3400-\u9fff-]{1,20}",tag) or length(tag)>20:
            return
        key = tag_key(tag)
        if key not in seen:
            candidates.append(tag)
            seen.add(key)
    if ai: add("AI")
    if game: add("游戏")
    for tag in found:
        if tag != "开源项目": add(tag)
    if game and dev: add("游戏开发")
    if ai and (dev or re.search(r"代码模型|编程模型|代码生成|编程助手",text)) and re.search(r"编程|写代码|coding|代码|开发游戏",text):
        add("AI编程")
    if ai and "视频生成" in detected: add("AI视频")
    if ai and "图像生成" in detected: add("AI绘画")
    if repo: add("开源项目")
    # Preserve meaningful suggested tags from the source if grounded in the
    # actual title/body/topic. Generic or unrelated guesses are not added.
    suggestions = []
    for source in (part, entry.get("xhs")):
        if isinstance(source,dict) and isinstance(source.get("tags"),list):
            suggestions.extend(source["tags"])
    for raw in suggestions:
        if not isinstance(raw,str): continue
        tag = unicodedata.normalize("NFKC",raw).strip().lstrip("#＃")
        if tag_key(tag) in seen: continue
        if tag in _GENERIC:
            if tag == "人工智能" and ai: add(tag)
            elif tag == "GitHub" and repo: add(tag)
        elif re.search(r"(?<![a-z0-9])"+re.escape(tag_key(tag))+r"(?![a-z0-9])",text):
            add(tag)
    if repo: add("GitHub")
    if ai: add("人工智能")
    if not candidates and platform == "bilibili": add("技术分享")
    limits = PLATFORM_LIMITS[platform]
    selected = []
    body,title = part.get("body",""),part.get("title","")
    prefix = title+"\n\n" if platform=="kuaishou" and body.splitlines() and body.splitlines()[0].strip()!=title.strip() else ""
    for tag in candidates:
        if len(selected)>=limits["tags"]: break
        proposed=selected+[tag]
        suffix="\n\n"+" ".join("#"+t for t in proposed)
        if limits.get("body_excludes_tags") or length(prefix+body+suffix)<=limits["body"]:
            selected.append(tag)
    return selected

def enrich_platform_tags(entry,part,platform):
    return {**part,"tags":recommended_tags(entry,part,platform)}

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
        value = validate_xhs(clean_part(value, entry))
        return validate_xhs(enrich_platform_tags(entry, value, "xhs"))
    part = {"title": TITLES.get(entry["id"]) or short_title(entry),
            "body": clean_part({"body": entry["body"]}, entry, "x")["body"], "tags": []}
    return validate_xhs(enrich_platform_tags(entry, part, "xhs"))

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


def clean_part(part, entry=None, platform=None):
    if not isinstance(part, dict) or not isinstance(part.get("body"), str):
        return part
    literal = prompt_literal(entry)
    body = without_social_source_links(part["body"], literal)
    if platform == "x":
        body = without_x_hashtags(body, literal)
    return {**part, "body": body}


def video_copy(entry, platform):
    supplied = (entry.get("platform_copy") or {}).get(platform)
    if supplied is not None:
        part = clean_part(supplied, entry)
        if platform == "bilibili" and isinstance(part,dict) and part.get("tags") == []:
            part = {**part, "tags": recommended_tags(entry, part, platform)}
        part = validate_video_copy(part, platform)
        return validate_video_copy(enrich_platform_tags(entry, part, platform), platform)
    base = xhs_copy(entry)
    title = (channels_title(base["title"]) if platform == "channels" else
             fit_title(entry["title"] if platform == "bilibili" else base["title"], PLATFORM_LIMITS[platform]["title"]))
    tags = []  # Fit the factual body before filling the remaining tag budget.
    if platform == "bilibili" and not tags:
        tags = recommended_tags(entry, base, platform)[:1] or ["技术分享"]
    if "publish_url" in entry:
        # The reviewed X copy already contains the complete core facts. Reuse
        # the full short copy instead of cutting an arbitrary third paragraph.
        # Bilibili can use the longer reviewed XHS draft when it fits.
        body = base["body"] if platform == "bilibili" else clean_part({"body": entry["body"]}, entry, "x")["body"]
        part = {"title": title, "body": body, "tags": tags}
        try:
            return validate_video_copy(enrich_platform_tags(entry, part, platform), platform)
        except ValueError:
            part = {**part, "body": clean_part({"body": entry["body"]}, entry, "x")["body"]}
            return validate_video_copy(enrich_platform_tags(entry, part, platform), platform)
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
    part = {"title": title, "body": "\n\n".join(kept) + suffix, "tags": tags}
    return validate_video_copy(enrich_platform_tags(entry, part, platform), platform)


def default_copy(entry, platforms=("x", "xhs")):
    result = {}
    for platform in platforms:
        if platform not in PLATFORM_ORDER:
            raise ValueError("未知的发布平台。")
        result[platform] = (clean_part({"body": entry["body"]}, entry, "x") if platform == "x" else xhs_copy(entry)
                            if platform == "xhs" else video_copy(entry, platform))
    return result


def validate_copy(value, platforms, entry=None):
    if not isinstance(value, dict) or set(value) - set(PLATFORM_ORDER):
        raise ValueError("发布文案格式无效。")
    result = {}
    for platform in platforms:
        part = clean_part(value.get(platform), entry, platform)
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
