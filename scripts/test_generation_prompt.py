"""Original prompt integrity through selection, manifest, archive and art eligibility."""
import copy
import hashlib
import importlib.util
import json
import sqlite3
import sys
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path

import batch
from generation_prompt import AI_ART_KIND, art_prompt_interest, prompt_digest, validate_prompt
import test_batch_platforms as fixtures

POST, WORK = fixtures.POST, fixtures.WORK


RAW = "  Cinematic portrait — light & fog.\r\n\r\n35mm, 水彩雾气，no text.  \n"
REPLY = "https://x.com/artist/status/1234567890123456790"


def original_prompt(text=RAW):
    return dict(text=text, source_url=REPLY, author="artist", language="en",
                sha256=prompt_digest(text))


class PromptIntegrityTests(unittest.TestCase):
    def test_exact_text_unicode_and_whitespace_survive_validation(self):
        data = original_prompt()
        self.assertEqual(validate_prompt(data, POST), data)
        self.assertEqual(validate_prompt(data)["text"].encode("utf-8"), RAW.encode("utf-8"))
        self.assertIsNot(validate_prompt(data), data)

    def test_changes_are_not_silently_normalized(self):
        for replacement in (RAW.strip(), RAW.replace("\r\n", "\n"), RAW.replace("水彩雾气", "fog")):
            with self.subTest(replacement=replacement), self.assertRaisesRegex(ValueError, "指纹"):
                validate_prompt({**original_prompt(), "text": replacement})

    def test_reply_must_belong_to_artwork_author(self):
        with self.assertRaisesRegex(ValueError, "同一作者"):
            validate_prompt(original_prompt(), "https://x.com/other/status/1234567890123456789")
        for source in ("https://x.com/artist", "https://x.com.evil.test/artist/status/1",
                       "https://x.com@evil.test/artist/status/1", "https://x.com/other/status/1"):
            with self.subTest(source=source), self.assertRaises(ValueError):
                validate_prompt({**original_prompt(), "source_url": source})


class PromptBatchTests(unittest.TestCase):
    build = fixtures.PlatformBatchTests.build

    def setUp(self):
        fixtures.PlatformBatchTests.setUp(self)
        self.candidate.update(content_kind=AI_ART_KIND, generation_prompt=original_prompt(), ai_generated=True)
        self.source["media"]["ai_generated"] = True
        self.source["visual_review"]["kind"] = "ai_output"
        self.source["xhs"]["title"] = "雾气和光，像电影里走出来！"
        self.source["xhs"]["body"] = "这束逆光，把雾气都照出了层次！\n\n提示词：\n" + RAW + "\n\nhttps://github.com/artist/hand-demo"

    def test_ai_flag_is_explicit_boolean_and_never_inferred_from_scope(self):
        source = copy.deepcopy(self.source)
        source["media"]["ai_generated"] = False
        with self.assertRaisesRegex(ValueError, "AI 原始成图"):
            self.build(source)

    def test_prompt_survives_build_and_archive_exactly(self):
        document, files = self.build()
        entry = document["items"][0]
        self.assertEqual(entry["generation_prompt"], original_prompt())
        self.assertIn(RAW, entry["xhs"]["body"])
        self.assertNotIn(RAW, entry["body"])
        self.assertIn(REPLY, [link["url"] for link in entry["sources"]])
        archive = self.root / "prompt-batch.zip"
        batch.create_archive(archive, document, files)
        restored = batch.validate_archive(archive)
        self.assertEqual(restored["items"][0]["generation_prompt"]["text"].encode("utf-8"), RAW.encode("utf-8"))

    def test_rewritten_or_translated_prompt_in_body_is_rejected(self):
        for value in ("cinematic portrait", RAW.replace("水彩雾气", "watercolour fog"), RAW.replace("\r\n", "\n")):
            source = copy.deepcopy(self.source)
            source["xhs"]["body"] = "新的介绍！\n\n" + value + "\n\nhttps://github.com/artist/hand-demo"
            with self.subTest(value=value), self.assertRaisesRegex(ValueError, "完整保留"):
                self.build(source)

    def test_unrecorded_prompt_edit_rejected_even_with_new_sha(self):
        source = copy.deepcopy(self.source)
        source["generation_prompt"] = original_prompt("AI invented replacement")
        with self.assertRaisesRegex(ValueError, "已核实候选原文"):
            self.build(source)

    def test_long_prompt_is_rejected_without_truncation(self):
        raw = "原始提示词不可删改。" * 120
        self.candidate["generation_prompt"] = original_prompt(raw)
        self.source["xhs"]["body"] = raw + "\n\nhttps://github.com/artist/hand-demo"
        with self.assertRaisesRegex(ValueError, "1000"):
            self.build()
        self.assertEqual(self.candidate["generation_prompt"]["text"], raw)

    def test_prompt_metadata_change_requires_visual_recheck_for_carryover(self):
        document, _ = self.build()
        self.candidate["generation_prompt"] = original_prompt(RAW + "more")
        source = copy.deepcopy(self.source)
        source.pop("visual_review")
        source["xhs"]["body"] = "新的介绍！\n\n" + RAW + "more\n\nhttps://github.com/artist/hand-demo"
        with self.assertRaisesRegex(ValueError, "新稿须填"):
            self.build(source, {document["items"][0]["id"]: document["items"][0]})


def art_candidate():
    now = datetime.now(timezone.utc)
    return {
        "event": "artist-prompt-work", "url": POST, "scope": "ai", "topic": "AI 艺术与提示词",
        "evidence": "Author original image and prompt reply checked together.",
        "status": "ready", "observed": now.isoformat(), "published": (now-timedelta(hours=2)).isoformat(),
        "change_at": (now-timedelta(hours=2)).isoformat(), "post": POST, "content_kind": AI_ART_KIND,
        "views": 3941, "likes": 122, "bookmarks": 27, "followers": None,
        "reposts": 5, "stars": None, "independent": 0, "discussion": 0,
        "media_kind": "official_screenshot", "ai_generated": True, "sha256": "a"*64,
        "generation_prompt": original_prompt(),
        "quality": {
            "kind": "substantive", "takeaway": "Save the author's original prompt and try its lighting.",
            "difference": "A complete artwork and reusable original prompt with clear composition.",
            "hook": "Cold fog behind a warm rim light, with the entire original prompt.",
            "evidence_level": "demonstrated", "evidence_refs": [POST, REPLY],
            "reader_value": 20, "contribution": 16, "appeal": 10, "audience": 10, "presentation": 5,
        },
    }


class ArtEligibilityTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        path = Path.home()/".codex/skills/lcl-x-dev-picks/scripts/pool.py"
        if not path.is_file():
            raise unittest.SkipTest("Installed local selection Skill is not present")
        spec = importlib.util.spec_from_file_location("art_test_pool", path)
        cls.pool = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(cls.pool)

    def check(self, item):
        now = datetime.now(timezone.utc)
        db = sqlite3.connect(":memory:")
        self.addCleanup(db.close)
        db.row_factory = sqlite3.Row
        self.pool.setup(db)
        db.execute("CREATE TABLE posts(project TEXT,slot TEXT,edition TEXT)")
        row = {"status": item["status"], "data": json.dumps(item), "observed": item["observed"], "url": item["url"]}
        return self.pool.blocked(db, row, now, now)

    def test_collectible_art_can_qualify_below_ten_thousand_views(self):
        self.assertTrue(art_prompt_interest(art_candidate()))
        self.assertEqual(self.check(art_candidate()), "")

    def test_general_topics_keep_original_attention_gate(self):
        item = art_candidate()
        item["content_kind"] = "external"
        self.assertEqual(self.check(item), "缺关注证据")

    def test_art_does_not_bypass_quality_recency_or_original_evidence(self):
        changes = [
            {"views": 2999}, {"likes": 10}, {"bookmarks": None},
            {"generation_prompt": None}, {"ai_generated": False},
            {"media_kind": "third_party_screenshot"}, {"sha256": ""},
            {"published": (datetime.now(timezone.utc)-timedelta(days=3)).isoformat()},
        ]
        for change in changes:
            with self.subTest(change=change):
                self.assertTrue(self.check({**art_candidate(), **change}))
        for field, value in [("appeal", 4), ("contribution", 6), ("reader_value", 6), ("evidence_level", "confirmed")]:
            item = art_candidate()
            item["quality"][field] = value
            with self.subTest(field=field):
                self.assertTrue(self.check(item))

    def test_visual_art_images_and_videos_do_not_need_prompt_or_high_reach(self):
        from art_selection_policy import configure_pool
        import importlib.util
        spec=importlib.util.spec_from_file_location("art_policy_pool",Path.home()/".codex/skills/lcl-x-dev-picks/scripts/pool.py")
        pool=importlib.util.module_from_spec(spec);spec.loader.exec_module(pool)
        configure_pool(pool)
        original=self.pool
        self.pool=pool
        try:
            for media_kind,generated in (("official_screenshot",False),("official_screenshot",True),("official_video",True),("official_video",False)):
                item=art_candidate()
                item.update(scope="art",content_kind="artwork",media_kind=media_kind,ai_generated=generated,views=200,likes=2,bookmarks=0)
                item.pop("generation_prompt")
                # Visual expression is the contribution; no technical novelty or reach required.
                item["quality"]["difference"]="Distinct composition, atmosphere and narrative"
                self.assertEqual(self.check(item),"")
                for change in ({"sha256":""},{"post":"https://example.org/unknown"},{"ai_generated":None},{"media_kind":"third_party_video"}):
                    self.assertTrue(self.check({**item,**change}))
                item["quality"]["appeal"]=4
                self.assertTrue(self.check(item))
            video=art_candidate()
            video.update(scope="art",media_kind="official_video")
            self.assertEqual(self.check(video),"")
        finally:
            self.pool=original

    def test_ready_art_registration_requires_original_prompt(self):
        item = art_candidate()
        item["generation_prompt"]["sha256"] = "0"*64
        db = sqlite3.connect(":memory:")
        self.addCleanup(db.close)
        self.pool.setup(db)
        with self.assertRaisesRegex(ValueError, "指纹"):
            self.pool.put(db, item)


if __name__ == "__main__":
    unittest.main()
