"""Import a public X link through the running local service, without any send action."""
import argparse
from http.client import HTTPConnection, HTTPException
import json
import time
from urllib.parse import urlencode

from x_import_source import normalize_x_url


ORIGIN = "http://127.0.0.1:18741"


def request(url, ident=None):
    connection = HTTPConnection("127.0.0.1", 18741, timeout=15)
    try:
        if ident is None:
            connection.request("POST", "/api/x-import", json.dumps({"url": url}), {
                "Origin": ORIGIN, "Content-Type": "application/json", "X-X-Picks-Action": "x-import"})
        else:
            connection.request("GET", "/api/x-import?" + urlencode({"id": ident}))
        response = connection.getresponse()
        job = json.loads(response.read(1024 * 1024))
        if response.status not in (200, 202):
            raise ValueError(job.get("message") or "导入失败。")
        if job.get("id") != url.rsplit("/", 1)[-1]:
            raise ValueError("返回的帖子编号与原帖不符。")
        return job
    except (OSError, HTTPException, json.JSONDecodeError) as exc:
        raise RuntimeError("无法连接导入服务，请先启动或更新本机选题页。") from exc
    finally:
        connection.close()


def main():
    parser = argparse.ArgumentParser(description="将 X 原帖导入本机并返回编辑链接，不发送内容。")
    parser.add_argument("url", help="公开的 X 帖子链接")
    parser.add_argument("--wait", type=int, default=240, help="等待转稿的秒数，0 表示立即返回进度链接")
    args = parser.parse_args()
    try:
        url = normalize_x_url(args.url)
        job = request(url)
        print(ORIGIN + "/?import=" + job["id"], flush=True)
        end = time.monotonic() + args.wait
        while job["state"] in {"queued", "running"} and time.monotonic() < end:
            time.sleep(2)
            job = request(url, job["id"])
        if job["state"] == "error":
            raise ValueError(job["message"])
        if job["state"] == "ready":
            print(job["entry"]["title"])
        print(job["message"])
    except (ValueError, RuntimeError) as error:
        parser.exit(1, str(error) + "\n")


if __name__ == "__main__":
    main()
