"""Loopback-only endpoints for private retrospective data; never a Pages asset."""
import json
from urllib.parse import urlsplit, parse_qsl

from analytics_report import markdown_report

PATHS = {"/api/analytics", "/api/analytics/status", "/api/analytics/reports", "/api/analytics/report"}


def get(handler):
    try:
        parsed = urlsplit(handler.path)
        service = handler.server.analytics
        if parsed.path == "/api/analytics/status":
            if parsed.query:
                raise ValueError("状态查询格式无效")
            service.recover()
            handler._json(200, service.status())
        elif parsed.path == "/api/analytics/reports":
            if parsed.query:
                raise ValueError("报告查询格式无效")
            handler._json(200, service.report_list())
        elif parsed.path == "/api/analytics/report":
            pairs = parse_qsl(parsed.query, keep_blank_values=True, strict_parsing=True, max_num_fields=2)
            values = dict(pairs)
            if len(values) != len(pairs) or set(values) not in ({"id"}, {"id", "format"}):
                raise ValueError("报告查询格式无效")
            if values.get("format", "json") not in {"json", "md"}:
                raise ValueError("报告格式无效")
            report = service.report(values["id"])
            if values.get("format") == "md":
                body = markdown_report(report).encode("utf-8")
                handler.send_response(200)
                handler.send_header("Content-Type", "text/markdown; charset=utf-8")
                handler.send_header("Content-Disposition", 'attachment; filename="' + report["id"] + '.md"')
                handler.send_header("Content-Length", str(len(body)))
                handler.end_headers()
                handler.wfile.write(body)
            else:
                handler._json(200, report)
        else:
            handler._json(405, {"message": "请从复盘面板发起分析。"})
    except FileNotFoundError:
        handler._json(404, {"message": "没有找到这份复盘报告。"})
    except (ValueError, TypeError):
        handler._json(400, {"message": "复盘查询格式无效。"})
    except (OSError, RuntimeError, AttributeError):
        handler._json(503, {"message": "暂时无法读取本机复盘，请稍后重试。"})


def post(handler):
    if urlsplit(handler.path).path != "/api/analytics":
        handler._json(405, {"message": "此复盘接口只供查看。"})
        return
    if handler.headers.get("X-X-Picks-Action") != "analytics":
        handler._json(403, {"message": "请从选题页的复盘入口操作。"})
        return
    if handler.headers.get_content_type() != "application/json":
        handler._json(415, {"message": "复盘请求格式错误。"})
        return
    try:
        length = int(handler.headers.get("Content-Length", "0"))
        if urlsplit(handler.path).query or not 0 < length <= 2048 or "Transfer-Encoding" in handler.headers:
            raise ValueError("复盘请求格式错误")
        payload = json.loads(handler.rfile.read(length).decode("utf-8"))
        if not isinstance(payload, dict):
            raise ValueError("复盘请求格式错误")
        action = payload.get("action")
        service = handler.server.analytics
        if action == "analyze" and set(payload) == {"action"}:
            service.recover()
            service.start("manual")
        elif action == "settings" and set(payload) == {"action", "enabled", "interval_days"}:
            service.settings(payload["enabled"], payload["interval_days"])
        elif action == "rollback" and set(payload) == {"action", "revision"}:
            service.rollback(payload["revision"])
        else:
            raise ValueError("复盘操作无效")
        status = service.status()
        handler._json(202 if (status.get("job") or {}).get("state") in {"queued", "running"} else 200, status)
    except (ValueError, TypeError, UnicodeError, RecursionError) as error:
        handler._json(400, {"message": str(error)[:100] or "复盘请求格式错误。"})
    except RuntimeError as error:
        handler._json(409, {"message": str(error)[:100] or "复盘状态已变化，请刷新重试。"})
    except (OSError, AttributeError):
        handler._json(503, {"message": "本机复盘暂时无法启动，请重试。"})
