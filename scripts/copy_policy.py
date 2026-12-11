"""Shared rules for new recommendation copy; historical receipts are immutable."""
import re
import unicodedata
from decimal import Decimal, InvalidOperation
from urllib.parse import urlsplit

EDITORIAL_RULES = """先读完整原帖正文、展开内容和已核实的一手资料，先理解主题、作者要传达的事实和读者价值，再用画面补充。没有正文才以视觉为主，禁止用封面想象视频动作。
标题和每个平台的正文都要让读者不看图也能知道具体游戏、工具、作品或模型名称。首句优先交代对象和核心发现；必要的金额、版本、密码、条件、操作步骤不能因为平台文案较短而丢失。先提炼核心事实，再独立改写；不要用泛泛的画面解说代替信息。
用本账号分享有趣发现的自然中文，少套话。禁用“原帖称”“据原帖”“作者表示”“原帖提到”“画面中可以看到”“视频中展示了”等转述模板；不自动附“原帖 @账号”“原作者：@账号”等独立来源署名行或来源履历。可自然提及有价值的作者贡献，尊重必要署名及平台转载声明。不得虚构亲测、原创、上市状态、开源许可、价格或效果。对未经证实的用户指定线索，明确写尚未确认、传闻或待核实，不把推测写成事实；自动选题仍不得选未经证实的传闻。
发帖正文仅在确有经核实的主项目开源仓库、官方产品页、作品官网或官方体验入口时加一个直达链接，单列最后一行。优先上游仓库。所有发布平台（含 X 本身）的正文均不附 X/Twitter 原帖直链、t.co 短链；其他社交、转载、资讯、聚合或推广地址只保留在选题来源元数据中，不附入正文；没有符合条件的链接就不加。不得删改作者公开的完整原始提示词。X 推荐正文不添加话题标签；其他平台单独填写与实际主体相关的产品、领域和技术话题，不蹭无关热词，不重复堆入正文。"""

# Avoid treating a social post, shortened URL, paper/news article or aggregator
# as a project home. Other hosts still require editorial verification of identity.
NON_PROJECT_HOSTS = frozenset("""
x.com twitter.com t.co twimg.com youtube.com youtu.be bilibili.com b23.tv
tiktok.com douyin.com kuaishou.com xiaohongshu.com xhslink.com
weibo.com weibo.cn facebook.com fb.com instagram.com threads.net threads.com
reddit.com redd.it discord.com discord.gg telegram.me t.me
medium.com substack.com patreon.com linktr.ee arxiv.org doi.org
news.ycombinator.com producthunt.com bluesky.social bsky.app
sopilot.net bluev.fun xbangdan.com tl1.com bit.ly tinyurl.com
""".split())
URL = re.compile(r'https?://[^\s<>"，。！？；、）】》]+', re.I)
TEMPLATE = re.compile(
    r"原帖\s*(?:称|表示|提到|说|指出|显示|描述|宣称|@)|据(?:原帖|帖子|该帖)|"
    r"作者\s*(?:表示|称|提到|指出|介绍称)|根据(?:原帖|帖子)(?:描述|内容)|"
    r"画面中(?:可以|能够|能)看到|视频(?:中)?(?:展示了|展示的是)|"
    r"^(?:素材来源|原作者|原帖)\s*[:：@]", re.M)


# Source metadata and publication copy are separate. Preserve project links,
# author attribution and verified verbatim prompts; discard X post/short URLs
# in editable legacy drafts as well as newly created publication snapshots.
SOCIAL_URL = re.compile(r'https?://[^\s<>"\'，。！？；、）】》)\]]+', re.I)
EMPTY_SOURCE_LINE = re.compile(r"^[ \t]*(?:(?:[-*•]\s*)?(?:X\s*原帖|原帖(?:链接|地址)?|原文(?:链接|地址)?|素材来源|来源(?:链接)?|参考链接|原作者链接|Source|Original post)\s*[:：]?)?[ \t]*$", re.I)

BOILERPLATE_AUTHOR_LINE = re.compile(r"^\s*(?:[-*•]\s*)?(?:\*\*)?原作者\s*[:：]\s*(?:\*\*)?@[A-Za-z0-9_]{1,15}(?:\*\*)?\s*$")

def without_social_source_links(text, literal=None):
    if not isinstance(text, str):
        return text
    marker = "\x00verified-source-prompt\x00"
    protected = bool(literal and isinstance(literal, str) and literal in text and marker not in text)
    checked = text.replace(literal, marker, 1) if protected else text
    changed = False
    def remove(match):
        nonlocal changed
        try:
            host = (urlsplit(match[0]).hostname or "").lower().rstrip(".")
        except ValueError:
            return match[0]
        if any(host == domain or host.endswith("." + domain) for domain in ("x.com", "twitter.com", "t.co", "twimg.com")):
            changed = True
            return ""
        return match[0]
    # Keep line breaks that belonged to the surrounding prose. Only remove a
    # source label when it would otherwise be left as an empty URL-only line.
    lines = []
    for line in checked.split("\n"):
        if BOILERPLATE_AUTHOR_LINE.fullmatch(line):
            changed = True
            continue
        cleaned = SOCIAL_URL.sub(remove, line)
        if cleaned != line:
            cleaned = re.sub(r"\[([^\]\n]*)\]\(\)", r"\1", cleaned).rstrip()
            if not cleaned.strip() or EMPTY_SOURCE_LINE.fullmatch(cleaned):
                continue
        lines.append(cleaned)
    if not changed:
        return text
    result = re.sub(r"\n{3,}", "\n\n", "\n".join(lines)).strip()
    return result.replace(marker, literal, 1) if protected else result



# X uses natural prose, not social topic labels. Protect links, verified
# literal prompts, inline/fenced code, directives, issue IDs and colors.
_X_TAG = re.compile(r"(?<![A-Za-z0-9_/#＃])[#＃]([\w-]+)")
_X_CODE = re.compile(r"(?:include|define|ifdef|ifndef|endif|pragma|if|else|elif|region|endregion|error|warning|version|extension|line|undef)$", re.I)
_X_HEX = re.compile(r"(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$", re.I)

def without_x_hashtags(text, literal=None):
    if not isinstance(text, str):
        return text
    marker = "\x00verified-x-literal\x00"
    protected = bool(isinstance(literal, str) and literal and literal in text and marker not in text)
    checked = text.replace(literal, marker, 1) if protected else text
    changed, fence, lines = False, False, []
    def is_topic(token):
        match = _X_TAG.fullmatch(token)
        return match and any(c.isalpha() for c in match[1]) and not _X_CODE.fullmatch(match[1]) and not _X_HEX.fullmatch(match[1])
    def replacement(match):
        nonlocal changed
        if not is_topic(match[0]):
            return match[0]
        changed = True
        return match[1]
    for line in checked.split("\n"):
        if re.match(r"^\s*\x60{3,}", line):
            fence = not fence
            lines.append(line)
            continue
        if fence:
            lines.append(line)
            continue
        tokens = line.strip().split()
        if tokens and all(is_topic(t) for t in tokens):
            changed = True
            continue
        pieces = re.split(r"(\x60[^\x60\n]*\x60|https?://\S+|\x00verified-x-literal\x00)", line)
        lines.append("".join(v if i % 2 else _X_TAG.sub(replacement, v) for i,v in enumerate(pieces)))
    if not changed:
        return text
    result = re.sub(r"\n{3,}", "\n\n", "\n".join(lines)).strip()
    return result.replace(marker, literal, 1) if protected else result

def project_resource(url):
    if not isinstance(url, str) or not url or re.search(r'[\s\\\x00-\x1f]', url):
        return False
    try:
        parts = urlsplit(url)
        host = parts.hostname
        return bool(parts.scheme == "https" and host and "." in host
                    and not host.rsplit(".", 1)[1].isdigit()
                    and not parts.username and not parts.password and parts.port in (None, 443)
                    and not any(host == blocked or host.endswith("." + blocked) for blocked in NON_PROJECT_HOSTS)
                    and not host.endswith((".local", ".localhost")))
    except ValueError:
        return False


def editorial_text(body, literal=None):
    if not isinstance(body, str) or not body.strip():
        raise ValueError("推荐正文为空，请重新转稿。")
    text = body
    if literal:
        # Only remove the verified literal block for style/link inspection.
        text = text.replace(literal, "", 1)
    if TEMPLATE.search(text):
        raise ValueError("请去掉原帖/作者转述模板及机械画面说明，改成自然分享口吻。")
    return text


def with_project_link(body, link="", *, known=(), literal=None):
    """Normalize only known standalone trailing source URLs; reject other URLs."""
    # Treat a verified verbatim prompt as an opaque span. Removing a URL
    # or trimming outer whitespace must never change that span.
    marker = "\u0000verified-prompt\u0000"
    if marker in body:
        raise ValueError("正文含无效字符。")
    protected = bool(literal and literal in body)
    text = (body.replace(literal, marker, 1) if protected else body).strip()
    last = text.rsplit("\n", 1)
    if len(last) > 1 and last[1].strip() in set(known) | ({link} if link else set()):
        if last[0].strip():
            text = last[0].rstrip()
    checked = text.replace(marker, "") if protected else text
    if URL.search(editorial_text(checked)):
        raise ValueError("正文只能附一个已核实的项目仓库或官网链接；原帖链接留在来源记录。")
    if link and not project_resource(link):
        raise ValueError("发布链接不是允许的项目入口。")
    if protected:
        text = text.replace(marker, literal, 1)
    return text + ("\n\n" + link if link else "")


def validate_publish_body(body, link="", literal=None):
    """Check persisted modern drafts without rewriting them."""
    if link:
        if not project_resource(link) or not body.endswith("\n\n" + link):
            raise ValueError("正文末行须为已核实的项目仓库或官网。")
        body = body[:-(len(link) + 2)]
    if URL.search(editorial_text(body, literal)):
        raise ValueError("发布正文含非项目链接。")
    return True


def _fold(text):
    return re.sub(r"[\W_]+", "", unicodedata.normalize("NFKC", text).casefold())


def required_source_terms(source):
    """Deterministic safeguards for clearly stated identifiers and access codes."""
    plain = URL.sub("", unicodedata.normalize("NFKC", source))
    names = re.findall(r"\b[A-Z]{2,8}[ -]?\d+(?:\.\d+)?\b", plain)
    codes = re.findall(r"(?:\b(?:safe|vault|door|unlock)\s+(?:code|combination)|保险箱密码|开锁密码|解锁码)\s*[:：#-]?\s*(\d{3,10})(?!\d)", plain, re.I)
    return list(dict.fromkeys([*names, *codes]))


def _money_values(source):
    # Short source posts with explicit USD prices: don't silently drop the amount.
    if len(source) > 700:
        return []
    values = []
    for match in re.finditer(r"(?:US\s*)?\$\s*(\d[\d,]*(?:\.\d+)?)(?:\s*(million|billion|thousand|[mbk])\b)?", source, re.I):
        try:
            number = Decimal(match[1].replace(",", ""))
            unit = (match[2] or "").lower()
            number *= {"million": 10**6, "m": 10**6, "billion": 10**9, "b": 10**9,
                       "thousand": 1000, "k": 1000}.get(unit, 1)
            values.append(number)
        except InvalidOperation:
            continue
    return list(dict.fromkeys(values)) if len(values) <= 3 else []


def _contains_usd(body, value):
    body = unicodedata.normalize("NFKC", body).replace(",", "")
    scale = {"万": 10**4, "亿": 10**8, "千": 1000, "百万": 10**6, "千万": 10**7,
             "million": 10**6, "billion": 10**9, "thousand": 1000, "m": 10**6, "b": 10**9, "k": 1000}
    for m in re.finditer(
        r"(?:(US\s*\$|\$|USD\s*)\s*)?(\d+(?:\.\d+)?)\s*(千万|百万|万|亿|千|million|billion|thousand|[mbk]\b)?\s*(美元|美金|美刀|USD|US dollars?|dollars?)?",
        body, re.I
    ):
        if not m[1] and not m[4]:
            continue
        try:
            if Decimal(m[2]) * scale.get((m[3] or "").lower(), 1) == value:
                return True
        except InvalidOperation:
            pass
    return False


def validate_core_facts(source, anchors, bodies):
    """Require model-selected, source-grounded fact terms and explicit numeric anchors
    in each complete body, never merely in a title or tag. This guards omissions;
    the original post's truth/accuracy is still an editorial question.
    """
    source = source or ""
    if not isinstance(anchors, list) or len(anchors) > 8 or (source.strip() and not anchors):
        raise ValueError("请先提炼原帖的核心事实及对应原文，再为各平台写稿。")
    terms = []
    for fact in anchors:
        if not isinstance(fact, dict) or set(fact) != {"source", "terms"}:
            raise ValueError("核心事实结构无效。")
        quote, words = fact["source"], fact["terms"]
        if not isinstance(quote, str) or not quote.strip() or quote not in source or len(quote) > 400:
            raise ValueError("核心事实必须引用真实原文片段作为依据。")
        if not isinstance(words, list) or not 1 <= len(words) <= 5:
            raise ValueError("每个核心事实须提供明确的必保留关键词。")
        for word in words:
            if not isinstance(word, str) or not 1 <= len(word.strip()) <= 80 or not _fold(word):
                raise ValueError("核心事实关键词无效。")
            terms.append(word)
    terms.extend(required_source_terms(source))
    prices = _money_values(source)
    for platform, body in bodies.items():
        if not isinstance(body, str):
            raise ValueError(platform + "正文无效。")
        for word in dict.fromkeys(terms):
            if word.isdecimal():
                ok = bool(re.search(r"(?<!\d)" + re.escape(word) + r"(?!\d)", body))
            else:
                ok = _fold(word) in _fold(body)
            if not ok:
                raise ValueError(f"{platform} 正文漏掉核心事实关键词：{word}。请重写，不要只写画面。")
        if any(not _contains_usd(body, value) for value in prices):
            raise ValueError(f"{platform} 正文漏掉原帖明确的美元金额或单位。")
    return True
