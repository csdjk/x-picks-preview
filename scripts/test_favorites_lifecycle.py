"""End-to-end favorite retention through archive expiry and simulated publishing."""
import tempfile
import time
import unittest
from datetime import datetime, timedelta
from pathlib import Path

from batch import BEIJING
from favorites import Favorites
from publisher import Publisher
from selection_history import SelectionHistory
from test_publisher import RecordingRunner
from test_selection_history import package


class FavoriteLifecycleTests(unittest.TestCase):
    def test_expired_favorite_can_publish_and_remains_after_confirmed_receipt(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            now = datetime.now(BEIJING).replace(microsecond=0)
            archive, batch, media = package(root, now - timedelta(days=4),
                                            data=b"original-favorite-video", suffix=".mp4")
            history = SelectionHistory(root / "x-picks-selection-history")
            record = history.record_archive(archive, now=now)
            edition = batch["updated_at"]
            event = batch["items"][0]["id"]
            favorites = Favorites(root)
            favorites.add(event, edition)
            favorites.add(event, edition)
            self.assertEqual(len(favorites.list()["items"]), 1)
            archive.unlink()
            original = media.read_bytes()
            media.unlink()
            history.record_attempt("future-refresh", "queued", now=now + timedelta(days=2))
            self.assertFalse((history.archives / (record["id"] + ".zip")).exists())
            favorites = Favorites(root)
            item = favorites.list()["items"][0]
            self.assertEqual(item["entry"]["body"], batch["items"][0]["body"])
            self.assertEqual(favorites.media(Path(item["entry"]["media"]["path"]).name).read_bytes(), original)
            runner = RecordingRunner()
            publisher = Publisher(root / "x-picks-publications", archives=root, runner=runner)
            publisher.submit({"action": "publish", "edition": edition, "event": event,
                              "platforms": ["x"], "source_nonce": "a" * 32})
            deadline = time.monotonic() + 8
            while publisher.active and time.monotonic() < deadline:
                time.sleep(0.02)
            self.assertFalse(publisher.active, "simulated publication did not finish")
            self.assertEqual(len(runner.calls), 1)
            self.assertTrue(publisher.history()["items"][0]["completed"])
            self.assertEqual(Favorites(root).list()["items"], [item])
            favorites.remove(event)
            self.assertEqual(favorites.list()["items"], [])
            self.assertTrue(publisher.history()["items"][0]["completed"])
            favorites.add(event, edition)
            self.assertEqual(favorites.list()["items"][0]["entry"]["body"], item["entry"]["body"])


if __name__ == "__main__":
    unittest.main()
