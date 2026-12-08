"""Regression tests for stable, per-selection media geometry in the site HTML."""

import json
import tempfile
import unittest
from pathlib import Path

from media_sizes import SIZE_BLOCK, embed_media_sizes


class MediaSizeTests(unittest.TestCase):
    def test_updates_visible_media_and_honors_image_orientation(self):
        from PIL import Image

        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            (site / "media").mkdir()
            index = site / "index.html"
            index.write_text('<script type="application/json" id="media-sizes">{}</script>', encoding="utf-8")
            with Image.new("RGB", (32, 18)) as picture:
                orientation = Image.Exif()
                orientation[274] = 6
                picture.save(site / "media/rotated.jpg", exif=orientation)
                picture.save(site / "media/wide.png")
                picture.save(site / "media/wide.gif")
            (site / "media/broken.jpg").write_bytes(b"bad")
            def read_sizes():
                block = SIZE_BLOCK.search(index.read_text(encoding="utf-8")).group()
                return json.loads(block.partition(">")[2].partition("<")[0])
            embed_media_sizes(site, ["media/rotated.jpg", "media/wide.png", "media/wide.gif", "media/broken.jpg", "media/file.mp4"])
            self.assertEqual(read_sizes(), {"media/rotated.jpg": [18, 32], "media/wide.png": [32, 18], "media/wide.gif": [32, 18]})
            embed_media_sizes(site, ["media/wide.png"])
            self.assertEqual(read_sizes(), {"media/wide.png": [32, 18]})


if __name__ == "__main__":
    unittest.main()
