"""Publishing an exact retained edition must not substitute the current batch."""
import copy
import hashlib
import json
import unittest
from datetime import timedelta
from pathlib import Path
from urllib.parse import quote
from unittest.mock import patch

import batch
from draft_bridge import find_entry, prepare_request
import selection_history
from selection_history import SelectionHistory
import test_generation_prompt as fixtures

NONCE = "0123456789abcdef" * 2


class HistoricalPublishingTests(unittest.TestCase):
    build = fixtures.PromptBatchTests.build

    def setUp(self):
        fixtures.PromptBatchTests.setUp(self)
        self.now -= timedelta(hours=2)
        self.candidate["observed"] = self.now.isoformat()
        self.history = SelectionHistory(self.root / "x-picks-selection-history")
        self.cache = self.root / "draft-cache"

    def exports(self):
        old, files = self.build()
        old_archive = self.root / f"x-picks-{old['date']}-old.zip"
        batch.create_archive(old_archive, old, files)
        record = self.history.record_archive(old_archive, source="scheduled")
        original_bytes = self.image.read_bytes()
        old_archive.unlink()

        current = copy.deepcopy(old)
        current_stamp = self.now + timedelta(hours=1)
        current["date"] = current_stamp.date().isoformat()
        current["updated_at"] = current_stamp.isoformat()
        entry = current["items"][0]
        entry["title"] = "Current batch with different copy and picture"
        entry["body"] = "This is the current draft, not the requested old copy.\n\n" + entry["url"]
        replacement = self.root / "current.png"
        replacement.write_bytes(b"distinct-current-image")
        fingerprint = batch.digest(replacement)
        entry["media"].update(path="media/" + fingerprint + ".png", sha256=fingerprint, filename=replacement.name)
        current_archive = self.root / f"x-picks-{current['date']}-current.zip"
        batch.create_archive(current_archive, current, {entry["media"]["path"]: replacement})
        self.history.record_archive(current_archive, source="manual")
        event = old["items"][0]["id"]
        link = f"xpicks-draft://compose/{old['date']}/{event}?edition={quote(old['updated_at'], safe='')}&source={NONCE}"
        return old, current, record, link, original_bytes

    def test_find_entry_uses_retained_exact_edition_when_original_temp_zip_is_gone(self):
        old, current, record, _, _ = self.exports()
        path, entry, attachments = find_entry(self.root, old["date"], old["items"][0]["id"], old["updated_at"])
        self.assertEqual(path, self.history.archives / (record["id"] + ".zip"))
        self.assertEqual(entry, old["items"][0])
        self.assertEqual(attachments, batch.validate_manifest(old))
        self.assertNotEqual(entry["body"], current["items"][0]["body"])
        self.assertEqual(entry["generation_prompt"]["text"].encode("utf-8"), fixtures.RAW.encode("utf-8"))

    def test_prepare_request_loads_original_text_and_image_bytes_without_launching_browser(self):
        old, current, _, link, original_bytes = self.exports()
        request = prepare_request(link, self.root, self.cache)
        self.assertEqual(request["text"], old["items"][0]["body"])
        self.assertEqual(request["mime"], "image/png")
        self.assertEqual(request["source_nonce"], NONCE)
        self.assertEqual(Path(request["media_file"]).read_bytes(), original_bytes)
        self.assertNotEqual(Path(request["media_file"]).read_bytes(), b"distinct-current-image")
        self.assertNotEqual(request["text"], current["items"][0]["body"])

    def test_current_and_historical_drafts_have_separate_content_addressed_files(self):
        old, current, _, link, original_bytes = self.exports()
        historical = prepare_request(link, self.root, self.cache)
        current_link = link.replace(quote(old["updated_at"], safe=""), quote(current["updated_at"], safe=""))
        current_request = prepare_request(current_link, self.root, self.cache)
        self.assertNotEqual(historical["media_file"], current_request["media_file"])
        self.assertEqual(Path(historical["media_file"]).read_bytes(), original_bytes)
        self.assertEqual(Path(current_request["media_file"]).read_bytes(), b"distinct-current-image")

    def test_wrong_event_or_missing_edition_does_not_fall_back_to_current(self):
        old, _, _, link, _ = self.exports()
        with self.assertRaisesRegex(ValueError, "这个版本的选题"):
            find_entry(self.root, old["date"], "missing-event", old["updated_at"])
        missing_edition = (self.now - timedelta(minutes=1)).isoformat()
        with self.assertRaisesRegex(ValueError, "这个版本的选题"):
            prepare_request(link.replace(quote(old["updated_at"], safe=""),
                                         quote(missing_edition, safe="")), self.root, self.cache)

    def test_expired_history_fails_without_using_current_or_deleting_sent_records(self):
        old, _, record, link, original_bytes = self.exports()
        sent = self.root / "x-picks-publications"
        (sent / "history-media").mkdir(parents=True)
        sent_image = sent / "history-media" / (hashlib.sha256(original_bytes).hexdigest() + ".png")
        sent_image.write_bytes(original_bytes)
        receipt = sent / "job-published.json"
        receipt.write_text(json.dumps({"entry": old["items"][0], "state": "published",
                                       "platforms": {"xhs": {"state": "published", "receipt": "confirmed"}}},
                                      ensure_ascii=False), encoding="utf-8")
        before = receipt.read_bytes()
        future = self.now + timedelta(days=6)
        actual_instant = selection_history.instant
        with patch.object(selection_history, "instant",
                          side_effect=lambda value=None: future if value is None else actual_instant(value)):
            with self.assertRaisesRegex(ValueError, "这个版本的选题"):
                prepare_request(link, self.root, self.cache)
            self.history.record_attempt("fresh-after-retention", "queued", now=future)
        self.assertFalse((self.history.archives / (record["id"] + ".zip")).exists())
        self.assertEqual(receipt.read_bytes(), before)
        self.assertEqual(sent_image.read_bytes(), original_bytes)

    def test_tampered_retained_original_is_rejected_even_with_valid_current_batch(self):
        old, _, record, link, _ = self.exports()
        retained = self.history.archives / (record["id"] + ".zip")
        retained.write_bytes(b"damaged old file")
        with self.assertRaisesRegex(ValueError, "原件不可用"):
            prepare_request(link, self.root, self.cache)


if __name__ == "__main__":
    unittest.main()
