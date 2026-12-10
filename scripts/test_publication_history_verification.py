"""Code-only redeploy readback across the five-day history boundary."""
import copy
import unittest
from datetime import datetime, timedelta
from unittest.mock import Mock, patch

import publish_pages
from batch import BEIJING
from selection_history import empty_index


class PublicationHistoryVerificationTests(unittest.TestCase):
    def batch(self, age=0):
        stamp = datetime.now(BEIJING)-timedelta(days=age)
        return {"version":7, "date":stamp.date().isoformat(),
                "updated_at":stamp.isoformat(), "items":[]}

    def verify(self, batch, entries, *, current=None, publication_sha=None, asset_ok=True):
        sha = "a"*64
        index = empty_index(current_edition=current if current is not None else batch["updated_at"])
        index["entries"] = entries
        values = {
            "data/latest.json": batch,
            "data/publication.json": {"sha256":publication_sha or sha,"removed":[]},
            "data/history.json": index,
        }
        def get(url, **kwargs):
            return Mock(ok=True, status_code=200,
                        json=lambda:copy.deepcopy(values[url.removeprefix(publish_pages.PAGES)]))
        with patch.object(publish_pages.requests,"get",side_effect=get), \
             patch.object(publish_pages.requests,"head",return_value=Mock(ok=asset_ok)), \
             patch.object(publish_pages,"validate_manifest",return_value={"media/fixture.png":"b"*64}):
            return publish_pages.matching_site(batch,sha)

    def test_retained_current_batch_requires_its_source_sha(self):
        batch=self.batch()
        self.assertTrue(self.verify(batch,[{"id":"a"*64}]))
        self.assertFalse(self.verify(batch,[]))
        self.assertFalse(self.verify(batch,[{"id":"b"*64}]))

    def test_expired_current_batch_can_redeploy_with_empty_history(self):
        self.assertTrue(self.verify(self.batch(age=5),[]))

    def test_history_current_edition_must_match_even_when_expired(self):
        for age in (0,5):
            with self.subTest(age=age):
                self.assertFalse(self.verify(self.batch(age),[{"id":"a"*64}],
                                             current="2000-01-01T06:00:00+08:00"))

    def test_publication_sha_and_media_readback_still_required(self):
        old=self.batch(age=5)
        self.assertFalse(self.verify(old,[],publication_sha="b"*64))
        self.assertFalse(self.verify(old,[],asset_ok=False))


if __name__=="__main__":
    unittest.main()
