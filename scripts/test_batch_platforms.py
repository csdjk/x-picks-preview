"""Verify dual-platform batches without changing source/media review gates."""
import copy
import hashlib
import json
import sqlite3
import sys
import tempfile
import types
import unittest
from datetime import datetime
from pathlib import Path
from unittest.mock import patch

from PIL import Image
import batch
from moderation import project_batch


POST = "https://x.com/artist/status/1234567890123456789"
WORK = "https://artist.example/works/hand-demo"
REPOSITORY = "https://github.com/artist/hand-demo"
REASON = {"difference": "手指碰到凸起时依次停下。", "takeaway": "查看完整演示并核对操作步骤。"}
XHS = {
    "title": "手指碰到凸起，竟然自己停了！",
    "body": "只挪手掌，手指竟然会自己弯过去！\n\n" + REPOSITORY,
    "tags": ["游戏开发", "开源项目"],
}


class PlatformBatchTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name).resolve()
        self.now = datetime.now(batch.BEIJING)
        self.image = self.root / "hand.png"
        image = Image.new("RGB", (16, 12), (20, 24, 28))
        image.putpixel((4, 6), (240, 180, 120))
        image.save(self.image)
        self.sha = batch.digest(self.image)
        (self.root / "body.txt").write_text("手指碰到凸起，竟然会自己停下！\n\n" + WORK, encoding="utf-8")
        sqlite3.connect(self.root / "发布记录.sqlite3").close()
        self.candidate = {
            "event": "hand-demo", "scope": "ai", "topic": "动画工具",
            "url": WORK, "github_repo": REPOSITORY, "stars": 1500,
            "media_kind": "official_screenshot", "media_url": POST, "sha256": self.sha,
            "post": POST, "views": 100000, "observed": self.now.isoformat(),
            "quality": copy.deepcopy(REASON),
            "work_match": {
                "post": POST, "work_url": WORK, "post_work": "Hand Demo",
                "page_work": "Hand Demo", "basis": "作者原帖与作品页均展示同一手势。",
                "post_video": "none",
            },
        }
        self.source = {
            "event": "hand-demo", "title": "手指碰到凸起，竟然会自己停下！", "text": "body.txt",
            "public_reason": copy.deepcopy(REASON), "xhs": copy.deepcopy(XHS),
            "media": {
                "file": "hand.png", "media_kind": "official_screenshot", "media_url": POST,
                "sha256": self.sha, "ai_generated": False,
            },
            "visual_review": {"kind": "artwork", "hook": REASON["difference"]},
        }

    def build(self, source=None, previous=None, *, require_copy_review=False):
        source = copy.deepcopy(self.source if source is None else source)
        selected = self.root / "selection.json"
        selected.write_text(json.dumps({
            "date": self.now.date().isoformat(), "updated_at": self.now.isoformat(), "items": [source],
        }, ensure_ascii=False), encoding="utf-8")
        pool, noon = types.ModuleType("pool"), types.ModuleType("noon")
        pool.ORIGINAL_KIND = "original_summary"
        pool.latest = lambda db, event: {"data": json.dumps(self.candidate)}
        pool.blocked = lambda *args: None
        pool.score = lambda candidate: (None, 88)
        noon.check_media = lambda *args: None
        with patch.dict(sys.modules, {"pool": pool, "noon": noon}), \
             patch.object(sys, "path", list(sys.path)), \
             patch.object(batch, "previous_items", return_value=copy.deepcopy(previous or {})):
            return batch.read_selection(selected, self.root, self.root / "test-skill",
                                        require_copy_review=require_copy_review)

    def test_v7_exports_independent_copy_and_preserves_verified_upstream(self):
        document, files = self.build()
        entry = document["items"][0]
        self.assertEqual(document["version"], 7)
        self.assertEqual(entry["url"], REPOSITORY)
        self.assertTrue(entry["body"].endswith("\n\n" + REPOSITORY))
        self.assertEqual(entry["xhs"]["title"], XHS["title"])
        self.assertEqual(entry["xhs"]["body"], XHS["body"])
        self.assertIn("开源项目", entry["xhs"]["tags"])
        self.assertIn("AI", entry["xhs"]["tags"])
        self.assertNotEqual(entry["xhs"]["body"], entry["body"])
        self.assertEqual(entry["sources"][0]["url"], REPOSITORY)
        self.assertIn(WORK, [source["url"] for source in entry["sources"]])
        self.assertEqual(entry["media"]["source"], POST)
        self.assertEqual(entry["media"]["sha256"], self.sha)
        self.assertEqual(entry["showcase"]["post"], POST)
        self.assertEqual(entry["scope"], "ai")
        self.assertIs(entry["media"]["ai_generated"], False, "AI subject matter is not proof of generated media")
        archive = self.root / "new-batch.zip"
        batch.create_archive(archive, document, files)
        self.assertEqual(batch.validate_archive(archive), document)

    def test_new_x_source_keeps_provenance_but_removes_social_link_and_requires_facts(self):
        # The source is an X post, not a verified project home.
        self.candidate.pop("github_repo")
        self.candidate.pop("stars")
        self.candidate["url"] = POST
        self.candidate["work_match"]["work_url"] = POST
        self.candidate["work_match"]["basis"] = "同一原帖的正文和附件。"
        text = "GTA 6! A beached yacht hides a $2,000,000 watch. Safe Code: 731997"
        caption = "GTA 6的搁浅游艇中藏有价值200万美元的手表。\n\n保险箱密码731997。"
        source = copy.deepcopy(self.source)
        source["title"] = "GTA 6游艇寻宝"
        source["xhs"] = {"title":"GTA 6游艇寻宝", "body":caption+"\n\n"+POST, "tags":["游戏"]}
        (self.root / "body.txt").write_text(caption+"\n\n"+POST, encoding="utf-8")
        with self.assertRaisesRegex(ValueError,"copy_review"):
            self.build(source,require_copy_review=True)
        source["copy_review"] = {"source_url":POST,"source_text":text,
            "anchors":[{"source":"A beached yacht hides a $2,000,000 watch.","terms":["游艇","手表"]}]}
        entry = self.build(source,require_copy_review=True)[0]["items"][0]
        self.assertEqual(entry["url"],POST)
        self.assertEqual(entry["publish_url"],"")
        self.assertEqual(entry["body"],caption)
        self.assertEqual(entry["xhs"]["body"],caption)
        self.assertNotIn("copy_review",entry)
        from platform_copy import default_copy, PLATFORM_ORDER
        for part in default_copy(entry,PLATFORM_ORDER).values():
            self.assertIn("731997",part["body"])
            self.assertNotIn(POST,part["body"])
        for missing in ("GTA 6","200万","731997","手表"):
            changed=copy.deepcopy(source)
            changed["xhs"]["body"]=caption.replace(missing,"")
            with self.subTest(missing=missing), self.assertRaises(ValueError):
                self.build(changed,require_copy_review=True)
        wrong=copy.deepcopy(source)
        wrong["xhs"]["body"]="原帖称"+caption
        with self.assertRaises(ValueError):
            self.build(wrong,require_copy_review=True)

    def test_ai_flag_is_explicit_boolean_and_never_inferred_from_scope(self):
        for value in (True, False):
            source = copy.deepcopy(self.source)
            source["media"]["ai_generated"] = value
            self.assertIs(self.build(source)[0]["items"][0]["media"]["ai_generated"], value)
        for value in (None, 0, 1, "true", "false"):
            source = copy.deepcopy(self.source)
            if value is None:
                source["media"].pop("ai_generated")
            else:
                source["media"]["ai_generated"] = value
            with self.subTest(value=value), self.assertRaisesRegex(ValueError, "ai_generated"):
                self.build(source)

    def test_new_batches_require_editorial_xiaohongshu_copy(self):
        source = copy.deepcopy(self.source)
        source.pop("xhs")
        with self.assertRaisesRegex(ValueError, "小红书"):
            self.build(source)
        source["xhs"] = {**XHS, "body": "正文\n\n" + WORK}
        with self.assertRaisesRegex(ValueError, "小红书正文末行"):
            self.build(source)

    def test_metadata_does_not_bypass_source_identity_review(self):
        self.candidate["work_match"]["work_url"] = "https://artist.example/different-work"
        with self.assertRaisesRegex(ValueError, "具体作品页"):
            self.build()

    def test_v6_history_remains_readable_without_new_fields(self):
        document, files = self.build()
        legacy = copy.deepcopy(document)
        legacy["version"] = 6
        entry = legacy["items"][0]
        entry.pop("xhs")
        entry.pop("publish_url")
        entry["media"].pop("ai_generated")
        archive = self.root / "legacy-v6.zip"
        batch.create_archive(archive, legacy, files)
        self.assertEqual(batch.validate_archive(archive), legacy)
        self.assertNotIn("xhs", legacy["items"][0])

    def test_v6_and_v7_carryovers_reuse_unchanged_visual_audit_then_add_metadata(self):
        original = self.build()[0]["items"][0]
        for legacy in (False, True):
            previous = copy.deepcopy(original)
            if legacy:
                previous.pop("xhs")
                previous["media"].pop("ai_generated")
            untouched = copy.deepcopy(previous)
            source = copy.deepcopy(self.source)
            source.pop("visual_review")
            source["xhs"] = {**XHS, "title": "这几根手指，省了好多操作！"}
            rebuilt = self.build(source, {"hand-demo": previous})[0]["items"][0]
            self.assertEqual(rebuilt["showcase"], original["showcase"])
            self.assertEqual(rebuilt["xhs"]["title"], source["xhs"]["title"])
            self.assertEqual(rebuilt["xhs"]["body"], source["xhs"]["body"])
            self.assertEqual(rebuilt["xhs"]["tags"], original["xhs"]["tags"])
            self.assertIs(rebuilt["media"]["ai_generated"], False)
            self.assertEqual(previous, untouched)

    def test_carryover_still_rejects_changed_reviewed_content(self):
        previous = self.build()[0]["items"][0]
        source = copy.deepcopy(self.source)
        source.pop("visual_review")
        source["title"] = "这是另一份还未审核的推荐语"
        with self.assertRaisesRegex(ValueError, "visual_review"):
            self.build(source, {"hand-demo": previous})
        source = copy.deepcopy(self.source)
        source.pop("visual_review")
        (self.root / "body.txt").write_text("新的事实描述尚未复核。\n\n" + WORK, encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "visual_review"):
            self.build(source, {"hand-demo": previous})

    def test_v7_rejects_missing_metadata_and_invalid_xiaohongshu_limits(self):
        document = self.build()[0]
        variations = []
        value = copy.deepcopy(document)
        value["items"][0].pop("xhs")
        variations.append(value)
        value = copy.deepcopy(document)
        value["items"][0]["media"].pop("ai_generated")
        variations.append(value)
        value = copy.deepcopy(document)
        value["items"][0]["media"]["ai_generated"] = 1
        variations.append(value)
        for edits in ({"title": "😀" * 11}, {"body": "字" * 1000 + "\n\n" + REPOSITORY},
                      {"tags": ["a", "b", "c", "d", "e", "f"]}):
            value = copy.deepcopy(document)
            value["items"][0]["xhs"].update(edits)
            variations.append(value)
        for value in variations:
            with self.subTest(entry=value["items"][0]), self.assertRaises(ValueError):
                batch.validate_manifest(value)

    def test_fifty_v7_entries_and_moderation_preserve_platform_metadata(self):
        document, files = self.build()
        source = document["items"][0]
        document["items"] = []
        for i in range(50):
            entry = copy.deepcopy(source)
            entry["id"] = "hand-" + str(i)
            entry["url"] = REPOSITORY + "-" + str(i)
            entry["publish_url"] = entry["url"]
            entry["body"] = entry["body"].replace(REPOSITORY, entry["url"])
            entry["xhs"]["body"] = entry["xhs"]["body"].replace(REPOSITORY, entry["url"])
            entry["sources"][0]["url"] = entry["url"]
            entry["repository"]["url"] = entry["url"]
            document["items"].append(entry)
        archive = self.root / "fifty-v7.zip"
        batch.create_archive(archive, document, files)
        self.assertEqual(len(batch.validate_archive(archive)["items"]), 50)
        projected = project_batch(document, ["hand-0"])
        batch.validate_manifest(projected)
        self.assertEqual(len(projected["items"]), 49)
        self.assertEqual(projected["items"][0]["xhs"], document["items"][1]["xhs"])
        self.assertIs(projected["items"][0]["media"]["ai_generated"], False)


if __name__ == "__main__":
    unittest.main()
