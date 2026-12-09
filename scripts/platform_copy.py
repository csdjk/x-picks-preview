"""Platform-specific copy with conservative defaults for historical editions."""
import re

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
    return {"title": title.strip(), "body": body.strip(), "tags": list(tags)}

def xhs_copy(entry, supplied=None):
    value = supplied if supplied is not None else entry.get("xhs")
    if value is not None:
        return validate_xhs(value)
    tags = ["AI", "创作工具", "技术分享"] if entry["scope"] == "ai" else ["游戏开发", "独立游戏", "游戏设计"]
    if entry.get("repository"):
        tags = [tags[0], "开源项目", "技术分享"]
    return validate_xhs({"title": TITLES.get(entry["id"]) or short_title(entry),
                         "body": entry["body"], "tags": tags})

def default_copy(entry, platforms=("x", "xhs")):
    return {platform: ({"body": entry["body"]} if platform == "x" else xhs_copy(entry)) for platform in platforms}

def validate_copy(value, platforms):
    if not isinstance(value, dict) or set(value) - {"x", "xhs"}:
        raise ValueError("发布文案格式无效。")
    result = {}
    for platform in platforms:
        part = value.get(platform)
        if platform == "xhs":
            result[platform] = validate_xhs(part)
        elif not isinstance(part, dict) or set(part) != {"body"} or not isinstance(part["body"], str) or not part["body"].strip() or len(part["body"]) > 2500 or "\x00" in part["body"]:
            raise ValueError("X 正文为空或过长。")
        else:
            result[platform] = {"body": part["body"].strip()}
    return result
