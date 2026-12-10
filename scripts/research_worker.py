"""Keep a research lease alive across preview-service restarts."""
import os
import signal
import subprocess
import sys
from contextlib import contextmanager
from pathlib import Path

@contextmanager
def lease(path):
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("a+b") as handle:
        if os.name == "nt":
            import msvcrt
            handle.seek(0, os.SEEK_END)
            if not handle.tell():
                handle.write(b"0")
                handle.flush()
            handle.seek(0)
            try:
                msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
            except OSError:
                yield False
                return
        else:
            import fcntl
            try:
                fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                yield False
                return
        yield True

def run(work, command, data, timeout=4*3600):
    with lease(work.parent / "research.lock") as acquired:
        if not acquired:
            print("研究进程仍在运行，已保留工作区，请稍后重试", file=sys.stderr, flush=True)
            return 75
        options = {"creationflags": getattr(subprocess, "CREATE_NO_WINDOW", 0)}
        if os.name != "nt":
            options["start_new_session"] = True
        child = subprocess.Popen(command, cwd=work, stdin=subprocess.PIPE, **options)
        try:
            child.communicate(data, timeout=timeout)
        except subprocess.TimeoutExpired:
            if os.name == "nt":
                subprocess.run(["taskkill", "/PID", str(child.pid), "/T", "/F"],
                               capture_output=True, timeout=15)
            else:
                os.killpg(child.pid, signal.SIGKILL)
            child.wait(timeout=15)
            print("研究超时，已保存的候选与素材保留，重试可以继续", file=sys.stderr)
            return 124
        return child.returncode

if __name__ == "__main__":
    if len(sys.argv) < 3:
        raise SystemExit("usage: research_worker.py WORKDIR COMMAND [ARGS...]")
    timeout = min(4 * 3600, max(1, float(os.environ.get("XPICKS_RESEARCH_TIMEOUT", 4 * 3600))))
    raise SystemExit(run(Path(sys.argv[1]).resolve(), sys.argv[2:], sys.stdin.buffer.read(), timeout=timeout))
