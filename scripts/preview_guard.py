"""Keep the local preview service alive, detached from any agent process tree."""
import os
import socket
import subprocess
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
PORT = 18741
CHECK_SEC = 5
SPAWN_COOLDOWN = 20
PYW = Path("C:/Users/Administrator/AppData/Local/Programs/Python/Python312/pythonw.exe")


def listening():
    with socket.socket() as sock:
        sock.settimeout(0.4)
        return sock.connect_ex(("127.0.0.1", PORT)) == 0


def spawn():
    env = dict(os.environ)
    for key in ("HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy"):
        env.pop(key, None)
    flags = 0x00000008 | 0x00000200  # DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP
    return subprocess.Popen(
        [str(PYW), "-B", "scripts/preview.py"],
        cwd=ROOT, env=env,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        creationflags=flags,
    )


def main():
    next_check = 0.0
    while True:
        now = time.monotonic()
        if now >= next_check and not listening():
            try:
                proc = spawn()
                next_check = now + SPAWN_COOLDOWN
                print(f"[{time.strftime('%H:%M:%S')}] spawned preview pid={proc.pid}", flush=True)
            except Exception as exc:
                next_check = now + CHECK_SEC
                print(f"[{time.strftime('%H:%M:%S')}] spawn failed: {exc}", flush=True)
        time.sleep(CHECK_SEC)


if __name__ == "__main__":
    main()
