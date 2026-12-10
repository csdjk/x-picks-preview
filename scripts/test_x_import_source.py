"""Offline checks for the public X status importer; no browser, account or network needed."""
from io import BytesIO
from pathlib import Path
import hashlib
import shutil
import subprocess
import tempfile
import unittest
from unittest.mock import patch

from PIL import Image

import x_import_source as source


ID = "2130387363301879969"
URL = f"https://x.com/fofrAI/status/{ID}"
TWEET = {"__typename": "Tweet", "id_str": ID, "user": {
    "id_str": "13579", "screen_name": "fofrAI", "name": "Creator"}, "text": "Game &amp; shaders"}
PHOTO = {"type": "photo", "media_url_https": "https://pbs.twimg.com/media/X_y-z.jpg"}
VIDEO = {"type": "video", "video_info": {"variants": [
    {"content_type": "application/x-mpegURL", "url": "https://video.twimg.com/master.m3u8"},
    {"content_type": "video/mp4", "bitrate": 128, "url": "https://video.twimg.com/small.mp4"},
    {"content_type": "video/mp4", "bitrate": 512, "url": "https://video.twimg.com/big.mp4?tag=20"}]}}


class ImportTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)

    def test_canonical_urls(self):
        for host in ["www.twitter.com", "x.com", "mobile.x.com", "twitter.com"]:
            value = f"https://{host}/fofrAI/status/{ID}/photo/2?secret=never-shared#ref"
            self.assertEqual(source.normalize_x_url(value), URL)
        self.assertEqual(source.normalize_x_url(f"x.com/i/web/status/{ID}/video/1"), f"https://x.com/i/status/{ID}")

    def test_invalid_link_never_makes_a_request(self):
        with patch.object(source, "_read") as request:
            for value in [None, [], "javascript:alert(1)", "https://x.com/a", URL + "/replies",
                          "https://x.com:8888/a/status/1", "https://x.com@google.com/a/status/1",
                          "https://x.com.localhost/a/status/1", "https://x.com/a/status/%31",
                          "http://localhost/a/status/1", "https://x.com/a/status/1\\@example.com",
                          "https://x.com/a/status/1\nhost:bad", URL + "00"]:
                with self.subTest(value=value), self.assertRaises(ValueError):
                    source.fetch_x_post(value, self.root)
            request.assert_not_called()

    def test_text_only_expands_project_links_without_fetching_them(self):
        tweet = dict(TWEET, text=TWEET["text"] + " https://t.co/a", entities={"urls": [
            {"url": "https://t.co/a", "expanded_url": "https://github.com/Author/Project"}]})
        with patch.object(source, "_json", return_value=tweet) as get:
            result = source.fetch_x_post(URL + "?private=never-shared", self.root)
        get.assert_called_once_with(f"https://cdn.syndication.twimg.com/tweet-result?id={ID}&lang=en&token=0")
        self.assertIsNone(result["media"])
        self.assertEqual(result["attachments"], [])
        self.assertEqual(result["links"], ["https://github.com/Author/Project"])
        self.assertEqual(result["text"], "Game & shaders https://github.com/Author/Project")

    def test_inaccessible_or_mismatched_posts_are_not_sent_to_other_providers(self):
        for tweet in [{}, dict(TWEET, id_str="123"), dict(TWEET, user={**TWEET["user"], "protected": True})]:
            with patch.object(source, "_json", return_value=tweet) as read, self.assertRaises(ValueError):
                source.fetch_x_post(URL, self.root)
            self.assertEqual(read.call_count, 1)

    def test_note_is_checked_against_post_id_author_and_body(self):
        tweet = dict(TWEET, note_tweet={"id": "note"})
        note = {"id": ID, "author": {"screen_name": "fofrAI", "id": "13579"},
                "text": "Game & shaders\n\nFull instructions"}
        with patch.object(source, "_json", side_effect=[tweet, {"tweet": note}]) as read:
            result = source.fetch_x_post(URL + "?private=never-shared", self.root)
        self.assertEqual(read.call_args.args[0], f"https://api.fxtwitter.com/i/status/{ID}")
        self.assertEqual(result["text"], note["text"])
        for wrong in [{"text": "different"}, {"id": "456"}, {"author": {**note["author"], "id": "456"}}]:
            with patch.object(source, "_json", side_effect=[tweet, {"tweet": {**note, **wrong}}]), \
                    self.assertRaises(RuntimeError):
                source.fetch_x_post(URL, self.root)

    def test_metadata_cannot_redirect_media_to_a_non_cdn_url(self):
        with patch.object(source, "_read") as download:
            for value in ["https://localhost/media/a.jpg", "http://pbs.twimg.com/media/a.jpg",
                          "https://pbs.twimg.com@127.0.0.1/media/a.jpg", "https://pbs.twimg.com/media/../a.jpg"]:
                with self.assertRaises(ValueError):
                    source._download(dict(PHOTO, media_url_https=value), self.root / "tmp", 1024)
            with self.assertRaises(ValueError):
                source._download({"type":"video", "video_info":{"variants":[
                    {"url":"https://video.twimg.com.example.org/bad.mp4", "content_type":"video/mp4"}]}},
                    self.root / "tmp", 100)
            download.assert_not_called()
        self.assertIsNone(source._NoRedirect().redirect_request(None, None, 302, "", {}, "http://localhost"))

    def test_stream_is_bounded_without_length_and_detects_truncation(self):
        for declared, limit in [(None, 3), ("6", 8), ("100", 8)]:
            stream = BytesIO(b"1234")
            stream.status = 200
            stream.headers = {"Content-Length": declared}
            with patch.object(source, "build_opener") as make, self.assertRaises(RuntimeError):
                make.return_value.open.return_value = stream
                source._read(URL, limit)

    def test_original_photos_and_content_hashes(self):
        photos = [PHOTO, dict(PHOTO, media_url_https="https://pbs.twimg.com/media/Second.jpg")]
        tweet = dict(TWEET, mediaDetails=photos, text=TWEET["text"] + " https://t.co/photo",
                     entities={"media": [{"url":"https://t.co/photo"}]})
        def image(url, limit, sink, **kwargs):
            self.assertTrue(url.endswith(".jpg:orig"))
            Image.new("RGB", (24, 36), "red" if "Second" in url else "blue").save(sink, "JPEG")
        with patch.object(source, "_json", return_value=tweet), patch.object(source, "_read", side_effect=image):
            result = source.fetch_x_post(URL, self.root)
        self.assertEqual(result["text"], "Game & shaders")
        self.assertEqual(result["media"], result["attachments"][0])
        self.assertEqual(len(result["attachments"]), 2)
        for media in result["attachments"]:
            digest = hashlib.sha256((self.root / media["path"]).read_bytes()).hexdigest()
            self.assertEqual(media["path"], f"media/{digest}.jpg")
            self.assertEqual(media["source"], URL)

    def test_video_best_mp4_first_and_retries_smaller(self):
        with patch.object(source, "_read", side_effect=[RuntimeError("unavailable"), None]) as read:
            self.assertEqual(source._download(VIDEO, self.root / "tmp", 1024), "video")
        self.assertEqual([c.args[0] for c in read.call_args_list],
                         ["https://video.twimg.com/big.mp4?tag=20", "https://video.twimg.com/small.mp4"])

    def test_bad_payload_cannot_be_mislabeled_as_an_attachment(self):
        path = self.root / "broken"
        path.write_bytes(b"<html>Access denied")
        with self.assertRaises(ValueError):
            source._picture(path)
        with self.assertRaises(ValueError):
            source._poster(path, self.root / "poster.jpg")

    @unittest.skipUnless(shutil.which("ffmpeg"), "ffmpeg is unavailable")
    def test_local_frame_extraction_and_primary_video_in_mixed_post(self):
        video = self.root / "clip.mp4"
        subprocess.run(["ffmpeg", "-v", "error", "-nostdin", "-f", "lavfi", "-i",
                        "color=c=blue:size=128x72:d=0.6", "-c:v", "mpeg4", str(video)], check=True)
        def media(url, limit, sink, **kwargs):
            if "pbs.twimg.com" in url:
                Image.new("RGB", (160, 90)).save(sink, "JPEG")
            else:
                sink.write(video.read_bytes())
        with patch.object(source, "_json", return_value=dict(TWEET, mediaDetails=[PHOTO, VIDEO])), \
                patch.object(source, "_read", side_effect=media):
            post = source.fetch_x_post(URL, self.root)
        self.assertEqual(post["media"], post["attachments"][1])
        self.assertEqual(post["media"]["type"], "video")
        frame = self.root / post["media"]["poster"]
        self.assertEqual(hashlib.sha256(frame.read_bytes()).hexdigest(), frame.stem)
        with Image.open(frame) as image:
            self.assertEqual(image.size, (128, 72))


if __name__ == "__main__":
    unittest.main()
