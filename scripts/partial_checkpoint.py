"""Validate independently finished research drafts into the sealed local store."""
import argparse
import json
import os
import sqlite3
import subprocess
import sys
import tempfile
from pathlib import Path

from batch import DAILY_TARGET, MAX_MANIFEST_BYTES, read_selection, require, validate_archive, validate_manifest
from merge_selection import save
from partial_selections import PartialSelections, partial_id

PROJECT = Path(__file__).resolve().parents[1]
SKILL = Path.home() / ".codex/skills/lcl-x-dev-picks"


def check_copy(single, folder, skill):
    manifest = folder / "manifest.json"
    save(manifest, single)
    result = subprocess.run([sys.executable, "-B", "-X", "utf8", str(skill / "scripts/check_copy.py"), str(manifest)],
                            cwd=folder, capture_output=True, timeout=45,
                            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    require(result.returncode == 0, "文案校验未通过: " + result.stdout.decode("utf-8", errors="replace")[-300:])


def recover_archive(job, source, base, previous, removed, *, skill=SKILL):
    """Recover a previously built, sealed archive without publishing it."""
    job = Path(job).resolve()
    archive = job / "verified.zip"
    if not archive.is_file():
        return None
    store = PartialSelections(job.parent.parent / "x-picks-selection-history")
    key = partial_id(job.name)
    old = store.record(key)
    accepted = {item["id"] for item in old["batch"]["items"]} if old else set()
    diagnostics = {}
    # validate_archive verifies all original hashes before extracting to a private directory.
    with tempfile.TemporaryDirectory(prefix="recovery-", dir=job) as temporary:
        folder = Path(temporary)
        batch = validate_archive(archive, site=folder)
        for item in batch["items"]:
            if item["id"] in accepted or item["id"] in removed:
                continue
            single = {**batch, "items": [item]}
            try:
                check_copy(single, folder, skill)
                paths = {name: folder / name for name in validate_manifest(single)}
                if store.append(job.name, source, single, paths, previous=previous, removed=removed, base=base):
                    accepted.add(item["id"])
            except (OSError, ValueError, RuntimeError, KeyError, TypeError, AttributeError, subprocess.SubprocessError) as error:
                diagnostics[item["id"]] = str(error)[:350]
        save(job / "archive-recovery-diagnostics.json", {"accepted": len(accepted), "pending": diagnostics})
    return store.record(key)


def checkpoint(job, source, base, previous, removed, *, skill=SKILL, stop=None):
    job = Path(job).resolve()
    work = job / "work"
    store = PartialSelections(job.parent.parent / "x-picks-selection-history")
    key = partial_id(job.name)
    selection = work / "selection.json"
    rules_path = job / "rules.json"
    if not selection.is_file() or not rules_path.is_file():
        return store.record(key)
    require(selection.resolve().parent == work.resolve() and selection.stat().st_size <= MAX_MANIFEST_BYTES,
            "研究清单位置或容量异常")
    spec = json.loads(selection.read_text(encoding="utf-8-sig"))
    if not isinstance(spec, dict) or set(spec) != {"date", "updated_at", "items"} or not isinstance(spec["items"], list):
        return store.record(key)
    require(len(spec["items"]) <= DAILY_TARGET, "研究清单超过目标数量")
    rules = json.loads(rules_path.read_text(encoding="utf-8"))
    previous = set(previous)
    banned = set(removed) | set(rules.get("excluded", []))
    existing = store.record(key)
    accepted = {item["id"] for item in existing["batch"]["items"]} if existing else set()
    failed = {}
    with tempfile.TemporaryDirectory(prefix="checkpoint-", dir=job) as temporary:
        folder = Path(temporary)
        for item in spec["items"]:
            if stop and stop.is_set():
                break
            if not isinstance(item, dict):
                continue
            event = item.get("event")
            if not isinstance(event, str) or event in accepted or event in banned:
                continue
            try:
                single_spec = folder / "selection.json"
                save(single_spec, {**spec, "items": [item]})
                batch, paths = read_selection(single_spec, work.resolve(), skill.resolve(), rules, require_copy_review=True)
                if len(batch["items"]) != 1:
                    continue
                check_copy(batch, folder, skill)
                if store.append(job.name, source, batch, paths, previous=previous, removed=banned, base=base):
                    accepted.add(event)
                    print("CHECKPOINT", len(accepted), event, flush=True)
            except (OSError, ValueError, RuntimeError, KeyError, TypeError, AttributeError, sqlite3.Error, subprocess.SubprocessError) as exc:
                failed[event] = str(exc)[:240]
        save(job / "checkpoint-diagnostics.json", {"accepted": len(accepted), "pending": failed})
    return store.record(key)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("job", type=Path)
    parser.add_argument("--source", choices=("manual","scheduled"), required=True)
    parser.add_argument("--base", required=True)
    args = parser.parse_args()
    # Explicit recovery of an already running job uses its frozen exclusion
    # snapshot, not candidate-provided commands or an unverified new baseline.
    data = json.loads((args.job / "work" / "excluded.json").read_text(encoding="utf-8"))
    value = checkpoint(args.job, args.source, args.base, {tuple(row) for row in data}, ())
    print(json.dumps({"id": value["id"] if value else None, "count": len(value["batch"]["items"]) if value else 0}))
