import hashlib
import json
import os
import tempfile
from contextlib import nullcontext
import unittest
from unittest.mock import patch
from pathlib import Path
from urllib.parse import quote
from zipfile import ZipFile

from batch import MANIFEST
from draft_bridge import open_draft, parse_link, prepare_request, record_status


DAY = "2026-12-08"
EDITION = DAY + "T11:19:30+08:00"
SOURCE = "0123456789abcdef" * 2
OLD_LINK = f"xpicks-draft://compose/{DAY}/sample?edition={quote(EDITION, safe='')}"
LINK = OLD_LINK + "&source=" + SOURCE
HOME = "https://example.org/sample/"
BODY = "样片\n" + HOME


class DraftBridgeTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.cache = self.root / "cache"

    def export(self, with_video=True, damage=False, text_only=False):
        cover, video = b"image bytes", b"video bytes"
        cover_hash = hashlib.sha256(cover).hexdigest()
        cover_name = f"media/{cover_hash}.jpg"
        video_name = f"media/{hashlib.sha256(video).hexdigest()}.mp4"
        media = {"path": cover_name, "sha256": cover_hash, "type": "image", "filename": "sample.jpg", "source": HOME}
        if with_video:
            media["preview_video"] = video_name
        item = {"id": "sample", "title": "样片", "topic": "游戏", "scope": "game", "url": HOME, "body": BODY,
                "score": 88, "original": False, "media": None if text_only else media,
                "sources": [{"kind": "official", "label": "官网", "url": HOME}]}
        with ZipFile(self.root / f"x-picks-{DAY}-test.zip", "w") as archive:
            archive.writestr(MANIFEST, json.dumps({"version": 3, "items": [item], "date": DAY, "updated_at": EDITION}))
            if not text_only:
                archive.writestr(cover_name, cover)
                if with_video:
                    archive.writestr(video_name, b"wrong bytes" if damage else video)

    def test_cover_with_original_clip_uses_verified_video(self):
        self.export()
        job = prepare_request(LINK, self.root, self.cache)
        self.assertEqual((job["text"], job["mime"], Path(job["media_file"]).read_bytes()), (BODY, "video/mp4", b"video bytes"))
        self.assertEqual(job["source_nonce"], SOURCE)

    def test_static_picture_and_text(self):
        self.export(with_video=False)
        job = prepare_request(LINK, self.root, self.cache)
        self.assertEqual((job["mime"], Path(job["media_file"]).read_bytes()), ("image/jpeg", b"image bytes"))
        self.export(text_only=True)
        self.assertEqual(prepare_request(LINK, self.root, self.cache), {"text": BODY, "media_file": None, "mime": None, "source_nonce": SOURCE})

    def test_repeat_while_uploading_does_not_launch_again_or_replace_status(self):
        root = self.root / "X Picks Draft"
        root.mkdir()
        record_status(root, parse_link(LINK), "opening")
        with patch.dict(os.environ, LOCALAPPDATA=str(self.root)), \
             patch("draft_bridge.opening", return_value=nullcontext(False)), \
             patch("draft_bridge.run_editor") as run:
            open_draft(LINK)
        run.assert_not_called()
        self.assertEqual(json.loads((root / "last-result.json").read_text(encoding="utf-8"))["state"], "opening")

    def test_same_selection_from_another_page_cannot_join_or_delay_an_opening(self):
        root = self.root / "X Picks Draft"
        root.mkdir()
        record_status(root, parse_link(LINK), "opening")
        other = LINK.replace(SOURCE, "b" * 32)
        with patch.dict(os.environ, LOCALAPPDATA=str(self.root)), \
             patch("draft_bridge.opening", return_value=nullcontext(False)), \
             patch("draft_bridge.time.monotonic", side_effect=[0, 0, 2]), patch("draft_bridge.time.sleep"), \
             patch("draft_bridge.run_editor") as run:
            with self.assertRaisesRegex(ValueError, "另一份 X 草稿"):
                open_draft(other)
        run.assert_not_called()
        record = (root / "last-result.json").read_text(encoding="utf-8")
        self.assertNotIn(SOURCE, record)
        self.assertEqual(json.loads(record)["state"], "opening")

    def test_new_source_after_brief_lock_gets_its_own_editor(self):
        root = self.root / "X Picks Draft"
        root.mkdir()
        record_status(root, parse_link(LINK), "opening")
        source = "b" * 32
        other = LINK.replace(SOURCE, source)
        with patch.dict(os.environ, LOCALAPPDATA=str(self.root)), \
             patch("draft_bridge.opening", side_effect=[nullcontext(False), nullcontext(True)]), \
             patch("draft_bridge.time.monotonic", side_effect=[0, 0, 0.1, 0.1]), patch("draft_bridge.time.sleep"), \
             patch("draft_bridge.prepare_request", return_value={"source_nonce": source}), \
             patch("draft_bridge.run_editor", return_value="reopened") as run:
            open_draft(other)
        run.assert_called_once_with(root, parse_link(other), {"source_nonce": source, "activate": True})
        last = json.loads((root / "last-result.json").read_text(encoding="utf-8"))
        self.assertEqual((last["id"], last["state"]), ("sample", "reopened"))

    def test_mismatches(self):
        self.export(damage=True)
        for link in [LINK, LINK.replace("sample", "different"), LINK.replace("T11", "T10")]:
            with self.subTest(link=link), self.assertRaises(ValueError):
                prepare_request(link, self.root, self.cache)

    def test_handler_only_accepts_one_edition_and_an_event(self):
        self.assertEqual(parse_link(LINK), (DAY, "sample", EDITION, SOURCE))
        with patch("draft_bridge.run_editor") as run:
            with self.assertRaisesRegex(ValueError, "刷新选题页"):
                open_draft(OLD_LINK)
            run.assert_not_called()
        for link in [LINK + "&path=elsewhere", LINK.replace("/sample?", "/../sample?"),
                     LINK.replace("compose", "untrusted"), LINK.replace("sample", "%2e%2e"), LINK + "#extra",
                     LINK + "&source=" + SOURCE, LINK.replace("source=", "edition="), LINK.replace(SOURCE, ""),
                     LINK.replace(SOURCE, "x" * 32), LINK.replace(SOURCE, "a" * 33), LINK.replace(SOURCE, SOURCE.upper())]:
            with self.subTest(link=link), self.assertRaises(ValueError):
                parse_link(link)


if __name__ == "__main__":
    unittest.main()
