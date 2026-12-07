"""Keep a late workflow from replacing a newer deployed selection."""

import json
import sys
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import Request, urlopen

from batch import timestamp

incoming = json.loads(Path(sys.argv[1]).read_text(encoding="utf-8"))
try:
    request = Request(sys.argv[2], headers={"Cache-Control": "no-cache", "User-Agent": "x-picks-preview"})
    with urlopen(request, timeout=20) as response:
        previous = json.load(response)
except HTTPError as error:
    if error.code != 404:
        raise
else:
    if timestamp(previous["updated_at"]) > timestamp(incoming["updated_at"]):
        sys.exit("线上已有更新一期，保留现有页面")
