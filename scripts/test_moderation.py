"""Offline regression coverage for owner-only moderation and Pages projection."""

import base64
import copy
import hashlib
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import moderation as m
from batch import create_archive, digest
from feedback_rules import parse_issue


def event(action, issue=4, author="csdjk", actor="csdjk", target="pick-a"):
    marker = m.MARKER + json.dumps({"date": "2026-12-08", "id": target}) + " -->"
    return {"action": action, "repository": {"full_name": m.REPO}, "sender": {"login": actor},
            "issue": {"number": issue, "user": {"login": author}, "body": marker,
                      "updated_at": "2026-12-08T09:31:00Z"}}


def state():
    return {"version": 1, "source": None, "issues": {}}


class ModerationTests(unittest.TestCase):
    def test_only_owner_initial_submission_binds_an_id(self):
        opened = event("opened")
        self.assertEqual(m.owner_action(opened), ("4", "pick-a"))
        self.assertIsNone(parse_issue(opened["issue"]))  # independent from votes
        for payload in (event("opened", author="guest"), event("opened", actor="guest"),
                        event("edited"), event("opened", target="../../path")):
            self.assertIsNone(m.owner_action(payload))
        self.assertEqual(m.owner_action(event("closed", target="changed")), ("4", None))

    def test_owner_close_and_reopen_in_any_delivery_order(self):
        s = state()
        m.update_removal(s, "4", None, (12, False))  # close arrived before opened
        m.update_removal(s, "4", "pick-a", (0, True))
        self.assertEqual(m.removed_ids(s), [])
        m.update_removal(s, "4", None, (15, True))
        m.update_removal(s, "4", None, (12, False))
        m.update_removal(s, "5", "pick-a", (0, True))
        m.update_removal(s, "4", None, (18, False))
        self.assertEqual(m.removed_ids(s), ["pick-a"])
        m.update_removal(s, "5", None, (20, False))
        self.assertEqual(m.removed_ids(s), [])
        with self.assertRaises(ValueError):
            m.update_removal(s, "4", "other", (21, True))

    def test_timeline_ignores_other_actors(self):
        ledger = [{"event": "closed", "id": 4, "actor": {"login": "csdjk"}, "created_at": "2026-12-08T09:31:00Z"},
                  {"event": "reopened", "id": 5, "actor": {"login": "other"}}]
        with patch.object(m, "gh_api", return_value=(200, ledger)):
            self.assertEqual(m.owner_transition("4"), ((4, False), "2026-12-08T09:31:00Z"))

    def test_publication_pointer_preserves_newer_work_on_rerun(self):
        s = state()
        older = {"updated_at": "2026-12-08T08:00:00+08:00", "release_id": 3}
        current = {"updated_at": "2026-12-08T09:00:00+08:00", "release_id": 4}
        for item in (older, current, older):
            m.promote(s, item)
        self.assertEqual(s["source"], current)
        m.promote(s, {**current, "release_id": 5})
        self.assertEqual(s["source"]["release_id"], 5)

    def test_atomic_retry_keeps_owners_concurrent_confirmations(self):
        remote = state()
        revisions = []
        def fake(method_path, *, method="GET", payload=None, allowed=()):
            if method == "GET":
                return 200, {"sha": str(len(revisions)), "content": base64.b64encode(json.dumps(remote).encode()).decode()}
            if not revisions:
                m.update_removal(remote, "2", "other", (0, True))
                revisions.append(1)
                return 409, None
            self.assertEqual(payload["sha"], "1")
            remote.update(json.loads(base64.b64decode(payload["content"])))
            return 200, {}
        with patch.object(m, "gh_api", fake), patch.object(m, "ensure_branch"), patch.object(m.time, "sleep"):
            m.change_state(lambda s: m.update_removal(s, "4", "pick-a", (0, True)))
        self.assertEqual(m.removed_ids(remote), ["other", "pick-a"])

    def test_register_and_render_delete_restore_and_keep_shared_media(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            day = "2026-12-08"
            batch = {"version": 3, "date": day, "updated_at": day + "T09:00:00+08:00", "items": []}
            paths = {}
            def asset(data, ext):
                sha = hashlib.sha256(data).hexdigest()
                key = "media/" + sha + ext
                path = root / Path(key).name
                path.write_bytes(data)
                paths[key] = path
                return key, sha
            poster, poster_sha = asset(b"poster", ".jpg")
            movie, _ = asset(b"movie", ".mp4")
            for name in ("pick-a", "pick-b"):
                link = "https://example.org/" + name
                image = {"type": "image", "path": poster, "filename": "poster.jpg",
                         "source": link, "sha256": poster_sha}
                if name == "pick-a":
                    image["preview_video"] = movie
                batch["items"].append({"id": name, "title": name, "scope": "game", "topic": "tech",
                                       "score": 83, "original": False, "url": link, "body": "Example\n" + link,
                                       "media": image, "sources": [{"url": link, "kind": "official", "label": "source"}]})
            temp_zip = root / "source.zip"
            create_archive(temp_zip, batch, paths)
            sha = digest(temp_zip)
            tag = f"picks-{day}-{sha[:12]}"
            temp_zip.rename(root / (tag + ".zip"))
            release = {"id": 10, "tag_name": tag, "draft": False,
                       "assets": [{"name": "selection.zip", "digest": "sha256:" + sha}]}
            source, _, _ = m.release_source(release, root)
            s = state()
            s["source"] = source
            def mutate(change):
                change(s)
                return s
            with patch.object(m, "read_state", side_effect=lambda: ("r", copy.deepcopy(s))), \
                    patch.object(m, "change_state", side_effect=mutate), \
                    patch.object(m, "gh_api", side_effect=lambda path, **kw: (200, []) if path.startswith("releases?") else (200, release)):
                with patch.object(m, "owner_transition", return_value=((0, True), "")):
                    self.assertTrue(m.register(event("opened"), root))
                target = root / "removed"
                m.render(root, target)
                visible = json.loads((target / m.MANIFEST).read_text(encoding="utf-8"))
                self.assertEqual(visible["items"], batch["items"][1:])
                self.assertTrue((target / poster).is_file())
                self.assertFalse((target / movie).exists())
                self.assertEqual(m.project_batch({**batch, "date": "2026-12-09"}, m.removed_ids(s))["items"], batch["items"][1:])
                with patch.object(m, "owner_transition", return_value=((16, False), "2026-12-08T09:31:00Z")):
                    self.assertTrue(m.register(event("closed", target="other"), root))
                target = root / "restored"
                m.render(root, target)
                self.assertEqual(json.loads((target / m.MANIFEST).read_text(encoding="utf-8")), batch)
                self.assertEqual((target / movie).read_bytes(), b"movie")


if __name__ == "__main__":
    unittest.main()
