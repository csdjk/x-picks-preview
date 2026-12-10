"""Check 50-pick editions through archive, supplement and publication entry points."""

import copy
import hashlib
import io
import json
import tempfile
import unittest
from argparse import Namespace
from contextlib import redirect_stdout
from pathlib import Path
from unittest.mock import patch

import batch
import merge_selection
import publish_pages
import release_history
from selection_history import SelectionHistory
from moderation import project_batch


def manifest(directory, count):
    result = {"version": 3, "date": "2026-12-09", "updated_at": "2026-12-09T08:00:00+08:00", "items": []}
    files = {}
    for index in range(count):
        event = f"work-{index}"
        url = f"https://example.org/works/{event}"
        kind, extension, companion = ("video", ".mp4", "poster") if index % 2 == 0 else ("image", ".png", "preview_video")
        media = {"type": kind, "filename": event + extension, "source": url}
        other_extension = ".png" if companion == "poster" else ".mp4"
        for name, extension in (("path", extension), (companion, other_extension)):
            contents = f"{event}-{name}".encode()
            sha = hashlib.sha256(contents).hexdigest()
            relative = f"media/{sha}{extension}"
            path = directory / Path(relative).name
            path.write_bytes(contents)
            files[relative] = path
            media[name] = relative
            if name == "path":
                media["sha256"] = sha
        result["items"].append({"id": event, "title": event, "scope": "game", "topic": "gameplay", "url": url,
                                "body": "One complete observation.\n\n" + url, "score": 85, "original": False,
                                "media": media, "sources": [{"kind": "official", "label": "work", "url": url}]})
    return result, files


class EditionCapacityTests(unittest.TestCase):
    def test_full_fifty_roundtrip_and_moderation_use_all_media(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            document, files = manifest(root, 50)
            archive = root / "selection.zip"
            batch.create_archive(archive, document, files)
            self.assertEqual(batch.validate_archive(archive, root / "site"), document)
            self.assertEqual(len(list((root / "site/media").iterdir())), 100)
            projected = project_batch(document, ["work-0"])
            needed = batch.validate_manifest(projected)
            remaining = root / "remaining.zip"
            batch.create_archive(remaining, projected, {name: files[name] for name in needed})
            self.assertEqual(len(batch.validate_archive(remaining)["items"]), 49)
            oversized = copy.deepcopy(document)
            oversized["items"].append(document["items"][0])
            with self.assertRaisesRegex(ValueError, "50"):
                batch.validate_manifest(oversized)

    def test_history_is_readable_and_publish_requires_explicit_history_count(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            document, files = manifest(root, 20)
            archive = root / "selection.zip"
            batch.create_archive(archive, document, files)
            self.assertEqual(batch.validate_archive(archive), document)
            with patch.object(publish_pages, "session") as session:
                with self.assertRaisesRegex(ValueError, "要求 50 条"):
                    publish_pages.deploy(archive, wait=0)
                session.assert_not_called()
            run = {"id": 1, "status": "completed", "conclusion": "success", "html_url": "https://example.org/run"}
            with patch.object(publish_pages, "session"), patch.object(publish_pages, "prepare_release"), \
                    patch.object(publish_pages, "latest_run", return_value=run), \
                    patch.object(publish_pages, "request") as request, \
                    patch.object(publish_pages, "matching_site", return_value=True), \
                    patch("selection_history.SelectionHistory", return_value=SelectionHistory(root / "history")), \
                    patch.object(release_history, "mirror_archive"), patch.object(release_history, "cleanup"), \
                    redirect_stdout(io.StringIO()):
                request.return_value.json.return_value = run
                publish_pages.deploy(archive, wait=1, expected_count=20)

    def test_merge_default_fills_fifty_and_retains_existing_order(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            baseline = {"date": "2026-12-09", "updated_at": "2026-12-09T08:00:00+08:00",
                        "items": [{"event": f"work-{i}", "title": f"Work {i}", "text": f"{i}.txt"} for i in range(20)]}
            extra = {"date": baseline["date"],
                     "items": [{"event": f"work-{i}", "title": f"Work {i}", "text": f"{i}.txt"} for i in range(15, 60)]}
            first, fragment = root / "selection.json", root / "extra.json"
            first.write_text(json.dumps(baseline), encoding="utf-8")
            fragment.write_text(json.dumps(extra), encoding="utf-8")
            with patch("sys.argv", ["merge_selection.py", str(first), str(fragment)]), \
                    redirect_stdout(io.StringIO()) as output:
                merge_selection.main()
            report = json.loads(output.getvalue())
            merged = json.loads(first.read_text("utf-8"))
            self.assertEqual(report["target"], 50)
            self.assertEqual(report["shortfall"], 0)
            self.assertEqual(report["total"], 50)
            self.assertEqual(merged["items"][:20], baseline["items"])
            self.assertEqual([item["event"] for item in merged["items"]], [f"work-{i}" for i in range(50)])
            with self.assertRaisesRegex(ValueError, "50"):
                merge_selection.merge(Namespace(selection=first, output=None, target=51))


if __name__ == "__main__":
    unittest.main()
