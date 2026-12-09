"""Exercise new selection gates without contacting X or publishing anything."""
import copy
import io
import json
import tempfile
import unittest
from datetime import date
from pathlib import Path
from unittest.mock import patch

from PIL import Image
from batch import collect_sources, posting_entry, preferred_project_link, previous_items, project_repository, validate_repository
from visual_review import discovery_links, rank, reviewed_showcase, validate_showcase


class VisualReviewTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.file = Path(self.tmp.name) / "cover.png"
        frame = Image.new("RGB", (12, 9))
        frame.putpixel((6, 4), (185, 93, 50))
        frame.save(self.file)
        self.paths = {"cover": self.file}
        self.source = {"event": "demo", "media": {}, "visual_review": {
            "kind": "artwork", "hook": "树冠随风摆动，橙色树叶散落在水面。"}}
        self.item = {"id": "demo", "original": False, "media": {"type": "image", "path": "cover"},
                     "public_reason": {"difference": "完整的作品画面。", "takeaway": "细看飘落的树叶。"}}
        self.candidate = {"post": "https://x.com/studio/status/1234?s=20", "views": 172000,
                          "observed": "2026-12-08T10:00:00+08:00"}

    def build(self):
        return reviewed_showcase(self.source, self.candidate, self.item, self.paths, None)

    def test_observed_views_follow_candidate_and_missing_stays_unknown(self):
        self.source["visual_review"]["views"] = 10000000
        check = self.build()
        self.assertEqual((check["post"], check["views"], check["observed_at"]),
                         ("https://x.com/studio/status/1234", 172000, self.candidate["observed"]))
        self.candidate["views"] = None
        self.assertEqual((self.build()["views"], self.build()["observed_at"]), (None, None))
        self.candidate.update(post="https://x.com/not-a-status", views=10)
        with self.assertRaises(ValueError):
            self.build()

    def test_repository_tracks_reviewed_upstream_and_domain(self):
        project = {"scope": "github", "url": "https://example.org/demo", "github_domain": "ai",
                   "github_repo": "https://github.com/studio/demo/releases/tag/v2", "stars": 1200}
        repo = project_repository(project)
        self.assertEqual(repo, {"url": "https://github.com/studio/demo", "stars": 1200, "domain": "ai"})
        sources = collect_sources({}, project, repo)
        validate_repository({"scope": "github", "repository": repo, "sources": sources})
        with self.assertRaises(ValueError):
            validate_repository({"scope": "github", "repository": repo, "sources": sources[:1]})
        game = {"scope": "game", "url": "https://studio.github.io/demo/", "stars_url": repo["url"] + "/stargazers",
                "stars": 125}
        self.assertEqual(project_repository(game)["domain"], "game")
        del game["stars_url"]
        self.assertIsNone(project_repository(game))
        with self.assertRaises(ValueError):
            project_repository({**game, "github_repo": "https://github.com/topics/shader"})

    def test_repository_leads_copy_while_work_match_keeps_the_reviewed_website(self):
        from media_identity import check_source_match
        repo = "https://github.com/studio/demo"
        site = "https://studio.github.io/demo/"
        post = self.candidate["post"]
        match = {"work_url": site, "post": post, "post_work": "Demo", "page_work": "Demo",
                 "basis": "作者原帖与官网展示同一个项目。", "post_video": "none"}
        source = {"official_website": site, "work_match": match}
        for scope in ("github", "ai", "game"):
            for old_url, ending in ((repo, repo), (site, site), (site, repo)):
                with self.subTest(scope=scope, old_url=old_url, ending=ending):
                    candidate = {"scope": scope, "url": old_url, "post": post, "github_repo": repo}
                    original = copy.deepcopy(candidate)
                    reviewed, body = preferred_project_link(source, candidate, f"项目开源了！\n\n{ending}")
                    check_source_match(reviewed, source)
                    entry = {"scope": scope, "url": reviewed["url"], "body": body, "original": False,
                             "repository": project_repository(candidate),
                             "sources": collect_sources(source, reviewed, project_repository(candidate)),
                             "media": {"source": site, "sha256": "unchanged"}}
                    snapshot = copy.deepcopy(entry)
                    published = posting_entry(entry)
                    self.assertEqual(candidate, original)
                    self.assertEqual(entry, snapshot)
                    self.assertEqual(reviewed["url"], site)
                    self.assertEqual((published["url"], published["body"]), (repo, f"项目开源了！\n\n{repo}"))
                    self.assertEqual([s["url"] for s in published["sources"]], [repo, site, post])
                    self.assertEqual(published["sources"][0]["kind"], "official")
                    self.assertEqual(published["media"], entry["media"])
                    self.assertEqual(posting_entry(published), published)
        for changed, text in (({**source, "work_match": {**match, "work_url": repo}}, f"正文\n\n{repo}"),
                              (source, "正文\n\nhttps://example.com/unrelated")):
            with self.subTest(changed=changed, text=text), self.assertRaises(ValueError):
                preferred_project_link(changed, candidate, text)

    def test_existing_github_project_without_website_override_is_migrated_explicitly(self):
        repo = "https://github.com/SalesforceAIResearch/BLIP-3D"
        site = "https://weikaih04.github.io/blip3d/"
        candidate = {"scope": "ai", "url": site, "github_repo": repo}
        draft = f"只给一张椅子照片，就能绕到背后看！\n\n{site}"
        reviewed, body = preferred_project_link({}, candidate, draft)
        self.assertEqual((reviewed, body), (candidate, draft))
        entry = {"scope": "ai", "url": site, "body": body, "original": False,
                 "repository": project_repository(candidate), "sources": collect_sources({}, candidate, project_repository(candidate))}
        result = posting_entry(entry)
        self.assertEqual(result["body"], draft.rpartition("\n")[0] + "\n" + repo)
        self.assertEqual(result["sources"][1], {"kind": "official", "label": "官方来源", "url": site})
        new_draft = result["body"]
        reviewed_new, body_new = preferred_project_link({}, candidate, new_draft)
        self.assertEqual(reviewed_new["url"], site)
        self.assertEqual(posting_entry({**entry, "body": body_new}), result)
        with self.assertRaises(ValueError):
            posting_entry({**entry, "body": "正文\n\nhttps://github.com/dependency/unrelated"})

    def test_website_and_reference_only_entries_keep_their_original_destination(self):
        old = "https://example.org/old"
        site = "https://studio.github.io/demo/"
        candidate = {"scope": "game", "url": old}
        source = {"official_website": site, "work_match": {"work_url": site},
                  "sources": [{"kind": "evidence", "label": "参考依赖", "url": "https://github.com/dependency/library"}]}
        reviewed, body = preferred_project_link(source, candidate, f"可以试试这个玩法！\n\n{old}")
        self.assertEqual((reviewed["url"], body), (site, f"可以试试这个玩法！\n\n{site}"))
        self.assertIsNone(project_repository(reviewed))
        entry = {"scope": "game", "url": site, "body": body, "original": False,
                 "repository": None, "sources": collect_sources(source, reviewed)}
        self.assertEqual(posting_entry(entry), entry)
        legacy = {key: value for key, value in entry.items() if key != "repository"}
        self.assertEqual(posting_entry(legacy), legacy)
        original = {**entry, "original": True, "repository": {"url": "https://github.com/studio/demo",
                                                               "domain": "game", "stars": None}}
        self.assertEqual(posting_entry(original), original)

    def test_repo_refresh_preserves_original_view_sample(self):
        self.candidate.update(views_post=self.candidate["post"], views_observed="2026-12-08T08:00:00+08:00")
        self.assertEqual(self.build()["observed_at"], self.candidate["views_observed"])
        for changed in ({"views_post": "https://x.com/different/status/42"},
                        {"views_observed": "2026-12-06T08:00:00+08:00"}):
            with self.subTest(changed=changed), patch.dict(self.candidate, changed), self.assertRaises(ValueError):
                self.build()

    def test_only_identical_published_content_can_be_carried(self):
        baseline = copy.deepcopy(self.item)
        self.source.pop("visual_review")
        result = reviewed_showcase(self.source, self.candidate, self.item, self.paths, baseline)
        self.assertEqual(result["kind"], "analysis")
        self.assertGreater(rank({"showcase": {**result, "kind": "artwork"}}, 80), rank({"showcase": result}, 100))
        self.item["title"] = "renamed"
        with self.assertRaises(ValueError):
            reviewed_showcase(self.source, self.candidate, self.item, self.paths, baseline)

    def test_original_proof_and_blank_image(self):
        self.item["original"] = True
        with self.assertRaises(ValueError):
            self.build()
        self.source["visual_review"]["proof"] = "运行游戏时可以看到树叶经过水面。"
        self.assertIsNone(self.build()["post"])
        Image.new("RGB", (200, 120), (150, 150, 150)).save(self.file)
        with self.assertRaises(ValueError):
            self.build()

    @patch("visual_review.duration", return_value=8.0)
    def test_video_requires_compared_frames_and_a_valid_choice(self, _):
        self.item["media"]["preview_video"] = "movie"
        self.paths["movie"] = self.file
        self.source["media"]["frame_seconds"] = 3.5
        for times in ([0, 0, 3.5], [1, 2, 4], [0, 3.5, 8], None):
            self.source["visual_review"]["frames"] = times
            with self.assertRaises(ValueError):
                self.build()
        self.source["visual_review"]["frames"] = [1, 3.5, 6]
        self.assertEqual(self.build()["kind"], "artwork")

    def test_public_field_rejects_tracking_or_unbound_view_counts(self):
        proof = self.build()
        for change in ({"post": self.candidate["post"]}, {"views": -1}, {"views": True}, {"observed_at": None}):
            with self.assertRaises(ValueError):
                validate_showcase({**proof, **change}, self.item["media"], False)

    @patch("batch.digest", return_value="verified-sha")
    @patch("batch.validate_archive")
    @patch("urllib.request.urlopen")
    def test_previous_requires_deployed_sha_and_same_date_excludes_removed(self, fetch, archive, _):
        archive.return_value = {"date": "2026-12-08", "items": [{"id": "shown"}, {"id": "removed"}]}
        def metadata(sha):
            return io.BytesIO(json.dumps({"sha256": sha, "removed": ["removed"]}).encode())
        fetch.return_value = metadata("verified-sha")
        self.assertEqual(set(previous_items(self.file, date(2026, 12, 8))), {"shown"})
        fetch.return_value = metadata("different")
        with self.assertRaises(ValueError):
            previous_items(self.file, date(2026, 12, 8))
        with self.assertRaises(ValueError):
            previous_items(self.file, date(2026, 12, 9))

    def test_search_separates_recent_posts_and_historical_references(self):
        from urllib.parse import parse_qs, urlsplit
        links = discovery_links(date(2026, 12, 8))
        queries = {k: parse_qs(urlsplit(v).query)["q"][0] for k, v in links.items() if urlsplit(v).hostname == "x.com"}
        self.assertIn("since:2026-12-06", queries["近期 @akella"])
        self.assertNotIn("since:", queries["风格参考 @double_burger_2"])
        self.assertTrue(any("AI" in k for k in queries))
        for name in ("GitHub 项目发布与源码", "开源作者实机演示"):
            self.assertIn("since:2026-12-06", queries[name])
            self.assertIn("filter:media", queries[name])
        self.assertIn("url:github.com", queries["GitHub 项目发布与源码"])
        self.assertIn("demo", queries["开源作者实机演示"])
        self.assertEqual(links["GitHub Trending 日榜"], "https://github.com/trending?since=daily")
        self.assertEqual(links["GitHub Trending 周榜"], "https://github.com/trending?since=weekly")

if __name__ == "__main__":
    unittest.main()
