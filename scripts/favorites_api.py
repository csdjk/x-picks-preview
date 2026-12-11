"""Local-only favorite API, using PreviewHandler's existing origin checks."""
import json
from urllib.parse import urlsplit

from favorites import API
from batch import EVENT
from publication_history import ASSET


def base(handler):
    return f"http://127.0.0.1:{handler.server.server_port}"


def get(handler, head_only=False):
    parsed = urlsplit(handler.path)
    try:
        if parsed.query:
            raise ValueError("收藏查询参数无效")
        service = handler.server.favorites
        if parsed.path == API and not head_only:
            handler._json(200, service.list(base(handler)))
            return
        name = parsed.path.removeprefix(API + "/media/")
        if not ASSET.fullmatch(name):
            raise ValueError("收藏素材标识无效")
        handler.history_asset = service.media(name)
        source = handler.send_head()
        if source:
            try:
                if not head_only:
                    handler.copyfile(source, handler.wfile)
            finally:
                source.close()
    except (ValueError, TypeError) as exc:
        if head_only:
            handler.send_response(404)
            handler.send_header("Content-Length", "0")
            handler.end_headers()
        else:
            handler._json(404, {"message": str(exc)[:200]})
    except (OSError, RuntimeError, AttributeError):
        handler._json(503, {"message": "本机收藏库暂时不可用。"})


def post(handler):
    if handler.headers.get("X-X-Picks-Action") != "favorites":
        handler._json(403, {"message": "请从选题工作台执行收藏操作。"})
        return
    if handler.headers.get_content_type() != "application/json":
        handler._json(415, {"message": "收藏请求格式错误。"})
        return
    try:
        length = int(handler.headers.get("Content-Length", "0"))
        if not 0 < length <= 4096 or "Transfer-Encoding" in handler.headers or urlsplit(handler.path).query:
            raise ValueError
        data = json.loads(handler.rfile.read(length).decode("utf-8"))
        if not isinstance(data, dict):
            raise ValueError
        action = data.get("action")
        event = data.get("event")
        if not isinstance(event, str) or not EVENT.fullmatch(event):
            raise ValueError
        if action == "add" and set(data) == {"action", "event", "edition"}:
            if not isinstance(data["edition"], str) or len(data["edition"]) > 50:
                raise ValueError
        elif action == "remove" and set(data) == {"action", "event"}:
            pass
        else:
            raise ValueError
    except (ValueError, TypeError, RecursionError):
        handler._json(400, {"message": "收藏选题标识或版本无效。"})
        return
    try:
        service = handler.server.favorites
        if action == "add":
            service.add(event, data["edition"])
        else:
            service.remove(event)
        handler._json(200, service.list(base(handler)))
    except (ValueError, TypeError) as exc:
        handler._json(409, {"message": str(exc)[:200]})
    except (OSError, RuntimeError, AttributeError):
        handler._json(503, {"message": "保存收藏失败，请检查本机服务和磁盘空间。"})
