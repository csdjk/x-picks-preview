"""Content-grounded topic recommendation and immutable copy regressions."""
import copy
import json
import re
import unittest
from pathlib import Path

from copy_policy import without_x_hashtags
from platform_copy import (
    PLATFORM_ORDER, PLATFORM_LIMITS, _TOPIC_RULES, _AI, _GAMES, _DEV, _GENERIC,
    default_copy, recommended_tags, validate_copy, length,
)

ENTRY = {
    "id": "gpt-gta-demo",
    "title": "用 GPT 制作 GTA 风格开放世界游戏",
    "scope": "game", "topic": "AI编程与游戏开发",
    "body": "用 GPT 制作 GTA 风格开放世界游戏，AI编程生成了游戏原型。",
    "publish_url": "", "media": {"type": "video"},
}

class TopicTagsTest(unittest.TestCase):
    def test_grounded_hot_names_for_every_non_x_platform(self):
        copies = default_copy(ENTRY, PLATFORM_ORDER)
        self.assertEqual(set(copies["x"]), {"body"})
        for platform in PLATFORM_ORDER[1:]:
            part = copies[platform]
            self.assertTrue({"AI", "游戏", "GPT", "GTA"} <= set(part["tags"]), (platform,part))
            self.assertNotIn("Unity", part["tags"])
            self.assertLessEqual(len(part["tags"]), PLATFORM_LIMITS[platform]["tags"])
            self.assertEqual(len(part["tags"]), len(set(t.casefold() for t in part["tags"])))
        self.assertEqual(validate_copy(copies, PLATFORM_ORDER, ENTRY), copies)
        self.assertGreater(len(copies["bilibili"]["tags"]), 5)

    def test_no_brand_guesses_or_prompt_only_mentions(self):
        entry = {"id":"chair-demo", "scope":"github", "title":"chair rendering", "topic":"材质",
                 "body":"A chair rendering example", "generation_prompt":{"text":"GTA GPT Claude"},
                 "repository":{"url":"https://github.com/example/chair"}}
        part = {"title":"chair rendering", "body":"A chair rendering example",
                "tags":["AI","GTA","GPT","Claude","开源项目"]}
        tags = recommended_tags(entry, part, "xhs")
        self.assertNotIn("AI",tags)
        self.assertNotIn("GPT",tags)
        self.assertNotIn("GTA",tags)
        self.assertNotIn("Claude",tags)
        self.assertIn("开源项目",tags)

    def test_only_relevant_source_suggestions_and_casefold_dedup(self):
        entry = {**ENTRY, "xhs":{"tags":["gpt","ＧＰＴ","明星","开放世界"]}}
        part = {"title":"GPT 与 GTA", "body":ENTRY["body"], "tags":["AI","ai","GPT","GTA","明星"]}
        tags = recommended_tags(entry,part,"bilibili")
        self.assertEqual(len(tags),len(set(t.casefold() for t in tags)))
        self.assertNotIn("明星",tags)
        self.assertIn("开放世界",tags)
        self.assertEqual(tags,recommended_tags(entry,{**part,"tags":tags},"bilibili"))

    def test_full_body_budget_never_truncates_body_to_force_tags(self):
        part = {"title":"GPT 游戏开发", "body":"字"*998, "tags":[]}
        self.assertEqual(recommended_tags(ENTRY,part,"xhs"),[])
        self.assertTrue(recommended_tags(ENTRY,part,"bilibili"))
        original = copy.deepcopy(part)
        recommended_tags(ENTRY,part,"xhs")
        self.assertEqual(part,original)

    def test_manual_non_x_tags_are_not_replaced(self):
        edited = {"xhs":{"title":"自定义标题","body":"实际文案","tags":["自定义标签"]}}
        self.assertEqual(validate_copy(edited,["xhs"],ENTRY),edited)
        edited["xhs"]["tags"] = []
        self.assertEqual(validate_copy(edited,["xhs"],ENTRY),edited)

    def test_x_hashtags_removed_but_code_and_literal_are_protected(self):
        literal = "原始提示词：#GTA #GPT"
        original = "正文提到 #GPT 和 C#。\n\n#AI #游戏 #GTA #3D #ゲーム\n\nhttps://example.org/#anchor\n#include <stdio.h>\n#FF00FF\n#123\n" + literal
        cleaned = without_x_hashtags(original,literal)
        self.assertIn("正文提到 GPT 和 C#。",cleaned)
        self.assertNotIn("#AI #游戏 #GTA",cleaned)
        self.assertNotIn("#3D",cleaned)
        self.assertNotIn("#ゲーム",cleaned)
        self.assertIn("https://example.org/#anchor",cleaned)
        self.assertIn("#include <stdio.h>",cleaned)
        self.assertIn("#FF00FF",cleaned)
        self.assertIn("#123",cleaned)
        self.assertTrue(cleaned.endswith(literal))
        self.assertEqual(cleaned,without_x_hashtags(cleaned,literal))
        copy_x=validate_copy({"x":{"body":"AI 游戏\n\n#AI #游戏"}},["x"],ENTRY)
        self.assertEqual(copy_x["x"]["body"],"AI 游戏")

    def test_client_vocabulary_matches_backend(self):
        js = (Path(__file__).resolve().parents[1]/"site/publisher.js").read_text(encoding="utf-8")
        value = re.search(r"const topicPolicy = (.*?);\n// END GENERATED TOPIC VOCABULARY",js)
        self.assertIsNotNone(value)
        data = json.loads(value[1])
        self.assertEqual(data,{"rules":[[tag,pattern.pattern] for tag,pattern in _TOPIC_RULES],
                               "ai":sorted(_AI),"games":sorted(_GAMES),"dev":sorted(_DEV),"generic":sorted(_GENERIC)})

if __name__ == "__main__":
    unittest.main()
