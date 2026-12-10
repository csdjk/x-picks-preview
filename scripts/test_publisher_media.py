"""Six-platform media and capability checks using local ZIP fixtures only."""
import copy
import hashlib
import io
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
from zipfile import ZipFile

from PIL import Image, ImageChops, ImageDraw
from platform_copy import PLATFORM_ORDER, default_copy
from publisher import available_platforms, media_for_job, douyin_covers, channels_covers, bilibili_cover


EDITION = "2026-12-09T20:58:29+08:00"
POST = "https://x.com/artist/status/1234567890123456789"
REPOSITORY = "https://github.com/artist/demo"


class PlatformMediaTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.cache = self.root / "cache"
        self.cache.mkdir()
        self.archive = self.root / "selection.zip"
        self.entry = {
            "id": "media-demo", "title": "这只手，碰到物体自己弯了！",
            "body": "只挪手掌，手指会自己贴合！\n\n" + REPOSITORY,
            "scope": "ai", "original": False, "repository": {"url": REPOSITORY},
            "url": "https://artist.example/demo", "showcase": {"post": POST},
        }

    def put(self, data, suffix):
        sha = hashlib.sha256(data).hexdigest()
        name = "media/" + sha + suffix
        with ZipFile(self.archive, "a") as output:
            output.writestr(name, data)
        target = self.cache / Path(name).name
        target.write_bytes(data)
        return name, sha, target

    def job(self, platforms=PLATFORM_ORDER):
        return {
            "edition": EDITION, "event": self.entry["id"], "source_nonce": "a" * 32,
            "requested": list(platforms), "copy": default_copy(self.entry, platforms),
        }

    def test_original_mp4_and_verified_cover_are_reused_without_reencoding(self):
        cover = io.BytesIO()
        Image.new("RGB", (16, 9), (40, 70, 90)).save(cover, format="JPEG")
        cover_name, cover_sha, cover_path = self.put(cover.getvalue(), ".jpg")
        video_name, video_sha, video_path = self.put(b"verified-original-video-fixture", ".mp4")
        self.entry["media"] = {"type": "image", "path": cover_name, "preview_video": video_name,
                               "source": POST, "sha256": cover_sha, "ai_generated": False}
        original = {"media_file": str(video_path), "mime": "video/mp4", "text": self.entry["body"]}
        assets = {cover_name: cover_sha, video_name: video_sha}
        with patch("publisher.prepare_request", return_value=original), \
             patch("publisher.find_entry", return_value=(self.archive, self.entry, assets)), \
             patch("publisher.compatible_gif") as conversion, \
             patch("publisher.subprocess.run", side_effect=AssertionError("Original MP4 must not be reencoded")):
            result = media_for_job(self.root, self.cache, self.job())
        conversion.assert_not_called()
        self.assertEqual({data["media_file"] for data in result.values()}, {str(video_path)})
        self.assertEqual({data["cover_file"] for data in result.values()}, {str(cover_path)})
        self.assertEqual(hashlib.sha256(cover_path.read_bytes()).hexdigest(), cover_sha)
        for platform, data in result.items():
            if platform in {"douyin", "channels"}:
                for key in ("cover_file_vertical", "cover_file_horizontal"):
                    self.assertTrue(Path(data[key]).is_file())
                    self.assertNotEqual(data[key], str(cover_path))
            elif platform == "bilibili":
                self.assertTrue(Path(data["cover_file_horizontal"]).is_file())
                self.assertEqual(data["cover_layout"]["kind"], "bilibili-shared-4x3-16x9-v1")
                self.assertNotIn("cover_file_vertical", data)
            else:
                self.assertNotIn("cover_file_vertical", data)
                self.assertNotIn("cover_file_horizontal", data)
        for platform in PLATFORM_ORDER[2:]:
            self.assertIs(result[platform]["original"], False)
            self.assertIs(result[platform]["ai_generated"], False, "AI category is not AI media evidence")
            self.assertEqual(result[platform]["source_url"], POST)
            self.assertEqual(result[platform]["source_author"], "@artist")
        self.assertEqual(video_path.read_bytes(), b"verified-original-video-fixture")

    def test_channels_covers_avoid_native_height_resampling_and_keep_the_whole_image(self):
        source = self.root / "channels-source.png"
        picture = Image.new("RGB", (1920, 1080), (90, 140, 180))
        ImageDraw.Draw(picture).rectangle((0, 0, 1919, 1079), outline=(255, 20, 20), width=8)
        picture.save(source)
        original_bytes = source.read_bytes()
        result = channels_covers(source, self.cache)
        for direction, size in [("vertical", (810, 1080)), ("horizontal", (1440, 1080))]:
            target = Path(result["cover_file_" + direction])
            stamp = target.stat().st_mtime_ns
            with Image.open(target) as padded:
                self.assertEqual(padded.size, size)
                expected = picture.copy()
                expected.thumbnail(size, Image.Resampling.LANCZOS)
                left, top = (size[0]-expected.width)//2, (size[1]-expected.height)//2
                recovered = padded.crop((left, top, left+expected.width, top+expected.height))
                self.assertIsNone(ImageChops.difference(expected, recovered).getbbox())
            self.assertEqual(channels_covers(source, self.cache), result)
            self.assertEqual(target.stat().st_mtime_ns, stamp)
        self.assertEqual(source.read_bytes(), original_bytes)

    def test_bilibili_cover_keeps_all_source_edges_in_both_native_crops(self):
        for size in [(80, 120), (120, 120), (160, 90)]:
            with self.subTest(size=size):
                source = self.root / f"cover-{size[0]}-{size[1]}.png"
                picture = Image.new("RGB", size, (90, 140, 180))
                pen = ImageDraw.Draw(picture)
                pen.rectangle((0, 0, size[0]-1, size[1]-1), outline=(255, 20, 20), width=2)
                picture.save(source)
                result = bilibili_cover(source, self.cache)
                target = Path(result["cover_file_horizontal"])
                stamp = target.stat().st_mtime_ns
                with Image.open(target) as padded:
                    w, h = padded.size
                    self.assertEqual(w * 3, h * 4)
                    self.assertLessEqual(w, 1440)
                    safe_h = w * 9 // 16
                    top = (h - safe_h) // 2
                    # One-pixel centering parity is permitted, but no source pixel is cropped.
                    recovered = padded.crop(((w-size[0])//2, (h-size[1])//2,
                                             (w-size[0])//2+size[0], (h-size[1])//2+size[1]))
                    self.assertIsNone(ImageChops.difference(picture, recovered).getbbox())
                    self.assertGreaterEqual((h-size[1])//2, top)
                    self.assertLessEqual((h-size[1])//2+size[1], top+safe_h)
                self.assertEqual(result["cover_layout"]["source_sha256"], hashlib.sha256(source.read_bytes()).hexdigest())
                self.assertEqual(result["cover_layout"]["sha256"], hashlib.sha256(target.read_bytes()).hexdigest())
                self.assertEqual(bilibili_cover(source, self.cache), result)
                self.assertEqual(target.stat().st_mtime_ns, stamp)

    def test_animation_capability_comes_from_verified_frames_not_gif_extension(self):
        for animated in (False, True):
            with self.subTest(animated=animated):
                picture = Image.new("RGB", (8, 8), "red")
                buffer = io.BytesIO()
                if animated:
                    picture.save(buffer, format="GIF", save_all=True,
                                 append_images=[Image.new("RGB", (8, 8), "blue")],
                                 duration=[100, 100], loop=0)
                else:
                    picture.save(buffer, format="GIF")
                name, sha, _ = self.put(buffer.getvalue(), ".gif")
                self.entry["media"] = {"type": "gif", "path": name, "sha256": sha, "source": POST}
                with patch("publisher.find_entry", return_value=(self.archive, self.entry, {name: sha})):
                    self.assertEqual(available_platforms(self.entry, self.root, EDITION),
                                     list(PLATFORM_ORDER if animated else PLATFORM_ORDER[:2]))
                with patch("publisher.find_entry", return_value=(self.archive, self.entry, {name: "0" * 64})):
                    with self.assertRaisesRegex(ValueError, "校验失败"):
                        available_platforms(self.entry, self.root, EDITION)

    def test_one_gif_conversion_is_shared_by_all_video_platforms(self):
        name, sha, path = self.put(b"verified-gif-fixture", ".gif")
        self.entry["media"] = {"type": "gif", "path": name, "sha256": sha, "source": POST, "ai_generated": True}
        converted = str(self.cache / "animation.mp4")
        with patch("publisher.prepare_request", return_value={"media_file": str(path), "mime": "image/gif"}), \
             patch("publisher.find_entry", return_value=(self.archive, self.entry, {name: sha})), \
             patch("publisher.compatible_gif", return_value=(converted, "video/mp4")) as conversion:
            result = media_for_job(self.root, self.cache, self.job())
        conversion.assert_called_once_with(path, self.cache)
        self.assertEqual(result["x"]["media_file"], str(path))
        for platform in PLATFORM_ORDER[1:]:
            self.assertEqual(result[platform]["media_file"], converted)
            self.assertEqual(result[platform]["mime"], "video/mp4")
            self.assertIs(result[platform]["ai_generated"], True)

    def test_video_adapters_never_receive_a_synthesized_still_as_video(self):
        name, sha, path = self.put(b"still-fixture", ".jpg")
        self.entry["media"] = {"type": "image", "path": name, "sha256": sha, "source": POST}
        with patch("publisher.prepare_request", return_value={"media_file": str(path), "mime": "image/jpeg"}), \
             patch("publisher.find_entry", return_value=(self.archive, self.entry, {name: sha})):
            with self.assertRaisesRegex(ValueError, "需要视频素材"):
                media_for_job(self.root, self.cache, self.job(("bilibili",)))


    def test_douyin_cover_contains_every_original_pixel_and_reuses_cached_variants(self):
        source = Image.new("RGB", (90, 160), (25, 70, 120))
        draw = ImageDraw.Draw(source)
        draw.rectangle((0, 0, 89, 4), fill=(255, 0, 0))
        draw.rectangle((0, 155, 89, 159), fill=(255, 255, 255))
        draw.rectangle((0, 5, 4, 154), fill=(0, 255, 0))
        draw.rectangle((85, 5, 89, 154), fill=(0, 0, 255))
        draw.text((10, 140), "@artist", fill=(255, 255, 0))
        buffer = io.BytesIO()
        source.save(buffer, format="PNG")
        _, original_hash, original = self.put(buffer.getvalue(), ".png")

        result = douyin_covers(original, self.cache)
        self.assertEqual(set(result), {"cover_file_vertical", "cover_file_horizontal"})
        before = {}
        for direction, ratio in (("vertical", (3, 4)), ("horizontal", (4, 3))):
            target = Path(result["cover_file_" + direction])
            self.assertNotEqual(target, original)
            self.assertIn(original_hash, target.name)
            self.assertIn("v1-" + direction, target.name)
            with Image.open(target) as picture:
                self.assertEqual(picture.mode, "RGB")
                self.assertEqual(picture.width * ratio[1], picture.height * ratio[0])
                self.assertLessEqual(max(picture.size), 1440)
                left, top = (picture.width - source.width) // 2, (picture.height - source.height) // 2
                crop = picture.crop((left, top, left + source.width, top + source.height))
                self.assertIsNone(ImageChops.difference(crop, source).getbbox(),
                                  "Every original edge, pixel and bottom attribution must remain intact")
                background = picture.copy()
                ImageDraw.Draw(background).rectangle((left, top, left + source.width - 1, top + source.height - 1), fill=0)
                self.assertIsNone(background.getbbox(), "Contain padding must be black")
            before[str(target)] = (target.stat().st_mtime_ns, target.read_bytes())
        self.assertEqual(hashlib.sha256(original.read_bytes()).hexdigest(), original_hash)

        with patch("PIL.Image.Image.save", side_effect=AssertionError("A verified cached cover must not be regenerated")):
            repeated = douyin_covers(original, self.cache)
        self.assertEqual(repeated, result)
        for target, expected in before.items():
            self.assertEqual((Path(target).stat().st_mtime_ns, Path(target).read_bytes()), expected)
        self.assertEqual(hashlib.sha256(original.read_bytes()).hexdigest(), original_hash)

    def test_large_covers_fit_the_bounded_canvas_without_cropping(self):
        source = Image.new("RGB", (1800, 3200), (30, 70, 100))
        draw = ImageDraw.Draw(source)
        draw.rectangle((0, 0, 1799, 99), fill=(255, 0, 0))
        draw.rectangle((0, 3100, 1799, 3199), fill=(255, 255, 255))
        draw.rectangle((0, 100, 99, 3099), fill=(0, 255, 0))
        draw.rectangle((1700, 100, 1799, 3099), fill=(0, 0, 255))
        buffer = io.BytesIO()
        source.save(buffer, format="PNG")
        _, original_hash, original = self.put(buffer.getvalue(), ".png")
        variants = douyin_covers(original, self.cache)
        for key, target in variants.items():
            with Image.open(target) as picture:
                self.assertEqual(max(picture.size), 1440)
                left, top, right, bottom = picture.getbbox()
                width, height = right - left, bottom - top
                self.assertLessEqual(width, source.width)
                self.assertLessEqual(height, source.height)
                self.assertLess(abs(width / height - source.width / source.height), .002)
                self.assertEqual(picture.getpixel(((left + right) // 2, top + 2)), (255, 0, 0))
                self.assertEqual(picture.getpixel(((left + right) // 2, bottom - 3)), (255, 255, 255))
                self.assertEqual(picture.getpixel((left + 2, (top + bottom) // 2)), (0, 255, 0))
                self.assertEqual(picture.getpixel((right - 3, (top + bottom) // 2)), (0, 0, 255))
        self.assertEqual(hashlib.sha256(original.read_bytes()).hexdigest(), original_hash)

    def test_cover_variants_honor_orientation_and_repair_incomplete_cache(self):
        source = Image.new("RGB", (80, 40), (100, 90, 50))
        ImageDraw.Draw(source).rectangle((0, 0, 9, 39), fill=(255, 255, 255))
        exif = Image.Exif()
        exif[274] = 6  # Display as 40x80 portrait; original bytes must remain unchanged.
        buffer = io.BytesIO()
        source.save(buffer, format="PNG", exif=exif)
        _, original_hash, original = self.put(buffer.getvalue(), ".png")
        expected = source.transpose(Image.Transpose.ROTATE_270)
        result = douyin_covers(original, self.cache)
        with Image.open(result["cover_file_vertical"]) as picture:
            left, top = (picture.width - expected.width) // 2, (picture.height - expected.height) // 2
            crop = picture.crop((left, top, left + expected.width, top + expected.height))
            self.assertIsNone(ImageChops.difference(crop, expected).getbbox())
        broken = Path(result["cover_file_horizontal"])
        broken.write_bytes(b"incomplete cache")
        repaired = douyin_covers(original, self.cache)
        self.assertEqual(repaired, result)
        with Image.open(broken) as picture:
            picture.verify()
        self.assertEqual(hashlib.sha256(original.read_bytes()).hexdigest(), original_hash)



if __name__ == "__main__":
    unittest.main()
