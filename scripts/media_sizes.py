"""Reserve the displayed size of each visible cover before the browser decodes it."""

import json
import re

SIZE_BLOCK = re.compile(r'(<script type="application/json" id="media-sizes">)[^<]*(</script>)')


def embed_media_sizes(site, assets):
    page = site / "index.html"
    if not page.is_file():
        return
    html = page.read_text(encoding="utf-8")
    if not SIZE_BLOCK.search(html):
        return
    sizes = {}
    try:
        from PIL import Image
    except ImportError:
        Image = None
    if Image is not None:
        for name in assets:
            if not name.endswith((".png", ".jpg", ".jpeg", ".gif")):
                continue
            try:
                with Image.open(site / name) as picture:
                    dimensions = picture.size
                    if picture.getexif().get(274) in (5, 6, 7, 8):
                        dimensions = dimensions[::-1]
                    sizes[name] = dimensions
            except (OSError, ValueError, Image.DecompressionBombError):
                # The browser still shows the normal placeholder or media retry state.
                continue
    data = json.dumps(sizes, separators=(",", ":"))
    page.write_text(SIZE_BLOCK.sub(lambda match: match[1] + data + match[2], html, count=1), encoding="utf-8")
