"""Regression checks for immutable selection history and bounded retention."""
import copy
import hashlib
import json
import tempfile
import unittest
from datetime import datetime, timedelta
from pathlib import Path
from unittest.mock import patch
from types import SimpleNamespace

from batch import BEIJING, create_archive, digest, validate_manifest
from selection_history import SelectionHistory, retained, write_public_index, MEDIA_BASE
import release_history
import moderation

NOW = datetime(2026, 12, 10, 18, 0, tzinfo=BEIJING)


def package(root, stamp, *, data=b"original-image", title="Example", event="pick-a", suffix=".png"):
    sha = hashlib.sha256(data).hexdigest()
    path = root / (sha + suffix)
    path.write_bytes(data)
    name = "media/" + path.name
    url = "https://example.org/" + event
    entry = {"id": event, "title": title, "scope": "game", "topic": "art",
             "score": 83, "original": False, "url": url, "body": title + "\n" + url,
             "media": {"type": "video" if suffix == ".mp4" else "image", "path": name,
                       "filename": "original" + suffix, "source": url, "sha256": sha},
             "sources": [{"url": url, "kind": "official", "label": "source"}]}
    batch = {"version": 3, "date": stamp.date().isoformat(), "updated_at": stamp.isoformat(), "items": [entry]}
    output = root / ("batch-" + stamp.strftime("%Y%m%d%H%M%S") + "-" + event + "-" + sha[:8] + ".zip")
    create_archive(output, batch, {name: path})
    return output, batch, path


class SelectionHistoryTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        self.history = SelectionHistory(self.root / "selection")

    def test_beijing_calendar_retention_includes_today_and_four_previous_dates(self):
        self.assertTrue(retained("2026-12-06", NOW))
        self.assertTrue(retained("2026-12-10", NOW))
        self.assertFalse(retained("2026-12-05", NOW))
        self.assertFalse(retained("2026-12-11", NOW))
        self.assertTrue(retained("2026-12-07", "2026-12-10T16:01:00Z"))
        self.assertFalse(retained("2026-12-06", "2026-12-10T16:01:00Z"))

    def test_multiple_daily_batches_are_independent_and_original_text_is_unchanged(self):
        ids = []
        for hour in (6, 12, 18):
            archive, batch, media = package(self.root, NOW.replace(hour=hour), title=f"  Prompt {hour}：\nA  B！")
            record = self.history.record_archive(archive, source="scheduled", now=NOW)
            ids.append(record["id"])
            self.assertEqual(self.history.manifest(record["id"], now=NOW), batch)
            self.assertEqual(self.history.media(media.name, now=NOW).read_bytes(), media.read_bytes())
        index = self.history.index(now=NOW, base_url="http://127.0.0.1:1234")
        self.assertEqual(len(index["entries"]), 3)
        self.assertEqual(len(set(ids)), 3)
        self.assertTrue(all(x["source"] == "scheduled" for x in index["entries"]))
        self.assertTrue(index["entries"][0]["manifest_url"].startswith("http://127.0.0.1:1234/api/selection/batch"))

    def test_partial_batch_remains_readable_after_failure_and_separately_addressable(self):
        from partial_selections import PartialSelections,partial_id
        from draft_bridge import find_entry,open_asset
        from datetime import datetime
        stamp=datetime.now(BEIJING)-timedelta(minutes=1)
        # Use a fully valid v7 entry, including the real asset fingerprint.
        archive,old,media=package(self.root,stamp)
        entry=old["items"][0]
        entry.update(scope="art", repository=None, public_reason={"difference":"A complete visual work","takeaway":"Observe the composition"},
                     showcase={"kind":"artwork","hook":"A clear visual composition","post":"https://x.com/artist/status/1234567890123456789","views":None,"observed_at":None},
                     xhs={"title":"艺术作品","body":"看这张艺术作品。\n\n"+entry["url"],"tags":["艺术"]})
        entry["sources"].append({"kind":"discovery","label":"Author post","url":entry["showcase"]["post"]})
        entry["media"]["ai_generated"]=False
        batch={**old,"version":7}
        key=partial_id("a"*32)
        store=PartialSelections(self.history.directory)
        self.assertTrue(store.append("a"*32,"manual",batch,{entry["media"]["path"]:media},previous=set(),removed=(),base=(stamp-timedelta(hours=1)).isoformat()))
        self.history.record_attempt("a"*32,"failed",phase="research",message="测试故障",started_at=stamp)
        rows=self.history.index(base_url="http://127.0.0.1:18741")["entries"]
        self.assertEqual(len(rows),1)
        self.assertEqual((rows[0]["id"],rows[0]["status"],rows[0]["count"]),(key,"partial",1))
        self.assertEqual(self.history.manifest(key),batch)
        self.assertEqual(self.history.media(media.name).read_bytes(),media.read_bytes())
        self.assertEqual(store.entry(batch["updated_at"],entry["id"])[1],entry)
        self.assertEqual(self.history.all_batches(),[])
        self.assertFalse(store.append("a"*32,"manual",batch,{entry["media"]["path"]:media},previous=set(),removed=(),base=(stamp-timedelta(hours=1)).isoformat()))

    def test_same_package_replay_does_not_create_an_extra_generation(self):
        archive, batch, _ = package(self.root, NOW)
        first = self.history.record_archive(archive, source="scheduled", now=NOW)
        second = self.history.record_archive(archive, source="imported", now=NOW)
        self.assertEqual(first["id"], second["id"])
        self.assertEqual(self.history.index(now=NOW)["entries"][0]["source"], "scheduled")
        self.assertEqual(len(self.history.index(now=NOW)["entries"]), 1)

    def test_complete_attempt_links_to_batch_and_failed_attempt_keeps_reason(self):
        self.history.record_attempt("job-a", "queued", started_at=NOW, source="scheduled", now=NOW)
        self.history.record_attempt("job-a", "running", phase="research", now=NOW)
        archive, _, _ = package(self.root, NOW)
        self.history.record_archive(archive, job_id="job-a", source="scheduled", now=NOW)
        self.history.record_attempt("job-a", "completed", now=NOW)
        self.history.record_attempt("job-b", "failed", message="X 页面暂不可用", now=NOW)
        rows = self.history.index(now=NOW)["entries"]
        self.assertEqual(len(rows), 2)
        self.assertEqual({x["status"] for x in rows}, {"ready", "failed"})
        self.assertEqual(next(x for x in rows if x["status"] == "failed")["message"], "X 页面暂不可用")

    def test_pruning_never_touches_source_archives_or_publication_history(self):
        archive, _, media = package(self.root, NOW - timedelta(days=4))
        record = self.history.record_archive(archive, now=NOW)
        cached = self.history.media(media.name, now=NOW)
        publication = self.root / "x-picks-publications" / "history-media" / media.name
        publication.parent.mkdir(parents=True)
        publication.write_bytes(b"published-original")
        self.history.record_attempt("new-day", "queued", now=NOW + timedelta(days=1))
        self.assertEqual(self.history.all_batches(now=NOW + timedelta(days=1)), [])
        self.assertFalse((self.history.archives / (record["id"] + ".zip")).exists())
        self.assertFalse(cached.exists())
        self.assertTrue(archive.exists())
        self.assertEqual(publication.read_bytes(), b"published-original")

    def test_history_read_filters_expired_items_without_deleting_files(self):
        archive, _, _ = package(self.root, NOW)
        record = self.history.record_archive(archive, now=NOW)
        self.assertEqual(self.history.index(now=NOW + timedelta(days=5))["entries"], [])
        self.assertTrue((self.history.archives / (record["id"] + ".zip")).exists())

    def test_removed_events_project_across_history_without_mutating_original(self):
        archive, batch, _ = package(self.root, NOW)
        record = self.history.record_archive(archive, now=NOW)
        self.assertEqual(self.history.manifest(record["id"], now=NOW, removed=["pick-a"])["items"], [])
        self.assertEqual(self.history.index(now=NOW, removed=["pick-a"])["entries"][0]["count"], 0)
        self.assertEqual(self.history.manifest(record["id"], now=NOW), batch)

    def test_same_timestamp_variants_resolve_exact_media(self):
        first, _, a = package(self.root, NOW, data=b"A", event="pick-a")
        second, _, b = package(self.root, NOW, data=b"B", event="pick-b")
        self.history.record_archive(first, now=NOW)
        self.history.record_archive(second, now=NOW)
        self.assertEqual(self.history.media(a.name, now=NOW).read_bytes(), b"A")
        self.assertEqual(self.history.media(b.name, now=NOW).read_bytes(), b"B")

    def test_invalid_identifiers_and_tampered_archive_are_rejected(self):
        archive, _, media = package(self.root, NOW)
        record = self.history.record_archive(archive, now=NOW)
        for value in ("../file.mp4", "file.mp4", media.name + "?download=1"):
            with self.assertRaises(ValueError):
                self.history.media(value, now=NOW)
        with self.assertRaises(ValueError):
            self.history.manifest("../history.sqlite3", now=NOW)
        owned = self.history.archives / (record["id"] + ".zip")
        owned.write_bytes(b"corrupted")
        with self.assertRaises(ValueError):
            self.history.find_edition(NOW.isoformat(), now=NOW)

    def test_public_history_contains_only_small_manifests_and_enforces_total_budget(self):
        archive, batch, _ = package(self.root, NOW)
        site = self.root / "site"
        site.mkdir()
        result = write_public_index(site, [(batch, digest(archive), "scheduled")],
                                    current_edition=batch["updated_at"], now=NOW)
        self.assertEqual(result["entries"][0]["media_base"], MEDIA_BASE)
        self.assertFalse((site / "media").exists())
        self.assertEqual(json.loads((site / result["entries"][0]["manifest_url"]).read_text(encoding="utf-8")), batch)
        with patch("selection_history.MAX_PUBLIC_SITE_BYTES", 1):
            with self.assertRaises(ValueError):
                write_public_index(site, [(batch, digest(archive), "scheduled")],
                                   current_edition=batch["updated_at"], now=NOW)

    def test_site_budget_reserves_bounded_overhead_without_increasing_archive_limit(self):
        from batch import MAX_SITE_BYTES
        from selection_history import MAX_PUBLIC_SITE_BYTES
        self.assertEqual(MAX_SITE_BYTES, 900 * 1024 ** 2)
        self.assertGreater(MAX_PUBLIC_SITE_BYTES, MAX_SITE_BYTES)
        self.assertLess(MAX_PUBLIC_SITE_BYTES, 1_000_000_000)
        archive, batch, _ = package(self.root, NOW)
        site = self.root / "site-budget"
        site.mkdir()
        # Model a full archive plus the shell and history index without
        # allocating a large video fixture.
        original_stat = Path.stat
        class Sized:
            def __init__(self, stat, size):
                self.stat, self.st_size = stat, size
            def __getattr__(self, key):
                return getattr(self.stat, key)
        payload = site / "large-media-fixture"
        payload.write_bytes(b"fixture")
        def sized_stat(path, *args, **kwargs):
            stat = original_stat(path, *args, **kwargs)
            return Sized(stat, MAX_SITE_BYTES) if path == payload else stat
        with patch.object(Path, "stat", sized_stat):
            index = write_public_index(site, [(batch, digest(archive), "scheduled")],
                                       current_edition=batch["updated_at"], now=NOW)
        self.assertEqual(len(index["entries"]), 1)


class ReleaseHistoryTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)

    def test_shared_original_media_uploads_once_and_replays_are_idempotent(self):
        originals = []
        for hour in (6, 12):
            archive, batch, _ = package(self.root, NOW.replace(hour=hour))
            sha = digest(archive)
            originals.append((archive, {"id": hour, "tag_name": f"picks-{batch['date']}-{sha[:12]}",
                                        "draft": False,
                                        "upload_url": f"https://uploads.github.com/repos/csdjk/x-picks-preview/releases/{hour}/assets{{?name,label}}"}))
        mirror = {"id": 99, "upload_url": "https://uploads.github.com/repos/csdjk/x-picks-preview/releases/99/assets{?name,label}"}
        inventories = {6: {}, 12: {}, 99: {}}
        uploaded = []
        def fake(client, method, url, **kwargs):
            number = int(url.split("/releases/")[1].split("/")[0])
            if method == "GET":
                return SimpleNamespace(json=lambda: list(inventories[number].values()))
            name = kwargs["params"]["name"]
            body = kwargs["data"].read()
            item = {"id": len(uploaded) + 1, "name": name, "size": len(body),
                    "digest": "sha256:" + hashlib.sha256(body).hexdigest(),
                    "label": kwargs["params"]["label"]}
            inventories[number][name] = item
            uploaded.append((number, name))
            return SimpleNamespace(json=lambda: item)
        with patch.object(release_history, "request", side_effect=fake):
            for archive, release in originals + originals:
                release_history.mirror_archive(None, release, archive, mirror=(mirror, inventories[99]))
        self.assertEqual(len([row for row in uploaded if row[0] == 99]), 1)
        self.assertEqual(len([row for row in uploaded if row[1] == "manifest.json"]), 2)

    def test_conflicting_immutable_asset_is_never_overwritten(self):
        path = self.root / "a.png"
        path.write_bytes(b"A")
        existing = {"a.png": {"digest": "sha256:" + "0" * 64, "size": 1}}
        with patch.object(release_history, "request") as call:
            with self.assertRaises(ValueError):
                release_history.upload(None, {}, existing, "a.png", path, "label")
            call.assert_not_called()

    def test_remote_cleanup_protects_current_sent_fresh_and_unowned_assets(self):
        archive, batch, media = package(self.root, NOW)
        history = SelectionHistory(self.root / "selection")
        sent = self.root / "x-picks-publications" / "history-media"
        sent.mkdir(parents=True)
        sent_name = "b" * 64 + ".mp4"
        (sent / sent_name).write_bytes(b"durable")
        names = [media.name, sent_name, "c" * 64 + ".png", "d" * 64 + ".png", "e" * 64 + ".png"]
        known = {name: {"id": i + 1, "name": name, "label": "x-picks-history-v1",
                        "created_at": (NOW - timedelta(days=3)).isoformat()}
                 for i, name in enumerate(names)}
        known[names[2]]["label"] = "unrelated"
        known[names[3]]["created_at"] = NOW.isoformat()
        with patch.object(release_history, "recent_releases", return_value=[]), \
                patch.object(release_history, "media_release", return_value=({"id": 99}, known)), \
                patch.object(release_history, "request") as call:
            release_history.cleanup(None, batch, "current", history, now=NOW)
        self.assertEqual(call.call_count, 1)
        self.assertEqual(call.call_args.args[1], "DELETE")
        self.assertTrue(call.call_args.args[2].endswith("/5"))
        self.assertEqual((sent / sent_name).read_bytes(), b"durable")

    def test_public_render_projects_removed_events_and_verifies_mirror(self):
        archive, batch, media = package(self.root, NOW)
        raw = json.dumps(batch, ensure_ascii=False).encode()
        sha = digest(archive)
        tag = f"picks-{batch['date']}-{sha[:12]}"
        manifest = {"name": "manifest.json", "id": 7, "size": len(raw),
                    "digest": "sha256:" + hashlib.sha256(raw).hexdigest(), "label": "x-picks-history-v1:scheduled"}
        release = {"id": 1, "tag_name": tag, "draft": False,
                   "assets": [manifest, {"name": "selection.zip", "digest": "sha256:" + sha}]}
        def gh(path, **kwargs):
            if path.startswith("releases?"):
                return 200, [release]
            if path.startswith("releases/tags/"):
                return 200, {"id": 99}
            if path.startswith("releases/99/assets"):
                return 200, [{"name": media.name, "digest": "sha256:" + media.stem}]
            raise AssertionError(path)
        site = self.root / "site"
        site.mkdir()
        with patch.object(moderation, "gh_api", side_effect=gh), \
                patch.object(moderation.subprocess, "run", return_value=SimpleNamespace(returncode=0, stdout=raw)):
            result = moderation.render_history(site, batch, now=NOW, removed=["pick-a"])
        saved = json.loads((site / result["entries"][0]["manifest_url"]).read_text(encoding="utf-8"))
        self.assertEqual(saved["items"], [])
        self.assertEqual(result["entries"][0]["count"], 0)


if __name__ == "__main__":
    unittest.main()
