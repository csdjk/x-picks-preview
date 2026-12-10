"""Use the exact same official X character counter as the browser workbench."""
import json
import shutil
import subprocess
from functools import lru_cache
from pathlib import Path


@lru_cache(maxsize=256)
def x_length(text):
    node = shutil.which("node")
    if not node:
        raise RuntimeError("本机 X 字数校验暂不可用")
    try:
        result = subprocess.run([node, str(Path(__file__).with_name("comment_text.mjs"))],
                                input=json.dumps({"text": text}, ensure_ascii=False), text=True, encoding="utf-8",
                                stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=10,
                                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        value = json.loads(result.stdout)
        if result.returncode or type(value.get("weightedLength")) is not int or type(value.get("valid")) is not bool:
            raise ValueError()
        return value
    except (OSError, ValueError, subprocess.TimeoutExpired) as error:
        raise RuntimeError("本机 X 字数校验暂不可用") from error
