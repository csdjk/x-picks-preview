"""Private loopback comment workbench endpoints."""
import json
from urllib.parse import parse_qsl, urlsplit

# A batch of 100 drafts needs room for the visible text of every row.
MAX_BODY_BYTES = 96000


def get(handler):
    try:
        parsed = urlsplit(handler.path)
        service = handler.server.comments
        if parsed.path == "/api/comments/status":
            if parsed.query:
                raise ValueError("状态查询格式无效")
            service.recover()
            handler._json(200, service.status())
        elif parsed.path == "/api/comments/items":
            pairs = parse_qsl(parsed.query, keep_blank_values=True, strict_parsing=True, max_num_fields=2)
            args = dict(pairs)
            if len(args) != len(pairs) or set(args) - {"view", "platform"}:
                raise ValueError("评论查询格式无效")
            handler._json(200, service.items(args.get("view", "pending"), args.get("platform")))
        else:
            handler._json(405, {"message": "请从评论工作台操作。"})
    except (ValueError, TypeError):
        handler._json(400, {"message": "评论查询格式无效。"})
    except (OSError, RuntimeError, AttributeError):
        handler._json(503, {"message": "暂时无法读取本机评论，请稍后重试。"})


def post(handler):
    if urlsplit(handler.path).path != "/api/comments":
        handler._json(405, {"message": "此评论接口只供查看。"})
        return
    if handler.headers.get("X-X-Picks-Action") != "comments":
        handler._json(403, {"message": "请从评论工作台操作。"})
        return
    if handler.headers.get_content_type() != "application/json":
        handler._json(415, {"message": "评论请求格式错误。"})
        return
    try:
        size = int(handler.headers.get("Content-Length", "0"))
        if urlsplit(handler.path).query or not 0 < size <= MAX_BODY_BYTES or "Transfer-Encoding" in handler.headers:
            raise ValueError("评论请求格式错误")
        payload = json.loads(handler.rfile.read(size).decode("utf-8"))
        if not isinstance(payload, dict):
            raise ValueError("评论请求格式错误")
        action = payload.get("action")
        service = handler.server.comments
        keys = set(payload)
        if action == "collect" and keys in ({"action"}, {"action", "platform"}):
            result = service.collect(platform=payload.get("platform", "x"))
        elif action == "limit" and keys == {"action", "platform", "limit"}:
            result = service.configure_limit(payload["platform"], payload["limit"])
        elif action == "reading_limit" and keys == {"action", "limit"}:
            result = service.configure_reading_limit(payload["limit"])
        elif action == "add_note" and keys == {"action", "url", "text", "draft"}:
            result = service.add_note(payload["url"], payload["text"], payload["draft"])
        elif action == "mark_note_done" and keys == {"action", "id", "revision", "draft"}:
            result = service.mark_note_done(payload["id"], payload["revision"], payload["draft"])
        elif action == "enqueue_note" and keys == {"action", "id", "revision", "draft"}:
            result = service.enqueue_note(payload["id"], payload["revision"], payload["draft"])
        elif action == "begin_note" and keys == {"action", "job_id", "revision"}:
            result = service.begin_note(payload["job_id"], payload["revision"])
        elif action == "finish_note" and keys == {"action", "job_id", "revision", "outcome"}:
            result = service.finish_note(payload["job_id"], payload["revision"], payload["outcome"])
        elif action == "stage_review" and keys == {"action", "references", "staged"}:
            result = service.stage_review(payload["references"], payload["staged"])
        elif action == "save" and keys == {"action", "id", "revision", "draft"}:
            result = service.save(payload["id"], payload["revision"], payload["draft"])
        elif action == "enqueue" and keys == {"action", "id", "revision", "draft", "account_id"}:
            result = service.enqueue(payload["id"], payload["revision"], payload["draft"], payload["account_id"])
        elif action == "enqueue_batch" and keys == {"action", "items"}:
            result = service.enqueue_batch(payload["items"])
        elif action == "skip" and keys == {"action", "id", "revision"}:
            result = service.skip(payload["id"], payload["revision"])
        elif action == "restore" and keys == {"action", "id", "revision"}:
            result = service.restore(payload["id"], payload["revision"])
        elif action == "cancel" and keys == {"action", "job_id"}:
            result = service.cancel(payload["job_id"])
        elif action == "reconcile" and keys == {"action", "job_id"}:
            result = service.reconcile(payload["job_id"])
        elif action in {"pause", "resume"} and keys == {"action"}:
            result = service.pause(action == "pause")
        elif action in {"pause", "resume"} and keys == {"action", "platform"} and payload["platform"] == "xhs":
            result = service.pause_notes(action == "pause")
        elif action == "settings" and keys == {"action", "enabled"}:
            result = service.configure(payload["enabled"])
        else:
            raise ValueError("评论操作无效")
        handler._json(202 if action in {"collect", "enqueue", "enqueue_batch", "reconcile"} else 200, result)
    except (ValueError, TypeError, UnicodeError, RecursionError) as error:
        handler._json(400, {"message": str(error)[:140] or "评论请求格式错误。"})
    except RuntimeError as error:
        handler._json(409, {"message": str(error)[:140] or "评论已变化，请刷新重试。"})
    except (OSError, AttributeError):
        handler._json(503, {"message": "本机评论暂时无法执行，请重试。"})
