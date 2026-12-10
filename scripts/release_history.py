"""Immutable release mirrors for five-day selection history (never social posts)."""
import hashlib
import json
import mimetypes
import re
import shutil
import tempfile
from pathlib import Path
from datetime import timedelta
from zipfile import ZipFile

from batch import MANIFEST, MAX_MANIFEST_BYTES, MAX_SITE_BYTES, digest, require, validate_archive, validate_manifest
from selection_history import (ASSET, HISTORY_LABEL, MEDIA_TAG, SelectionHistory, checked_file, retained, instant)

REPO = "csdjk/x-picks-preview"
API = f"https://api.github.com/repos/{REPO}"
TAG = re.compile(r"picks-(\d{4}-\d{2}-\d{2})-([0-9a-f]{12})")


def request(client, method, url, **kwargs):
    from publish_pages import request as call
    return call(client, method, url, **kwargs)


def assets(client, release):
    result = {}
    for page in range(1, 101):
        rows = request(client, "GET", f"{API}/releases/{release['id']}/assets",
                       params={"per_page": 100, "page": page}).json()
        require(isinstance(rows, list), "发行附件列表无效")
        for item in rows:
            require(item["name"] not in result, "发行附件存在重名")
            result[item["name"]] = item
        if len(rows) < 100:
            return result
    raise ValueError("历史素材附件列表超限")


def media_release(client):
    response = request(client, "GET", f"{API}/releases/tags/{MEDIA_TAG}", accept_missing=True)
    if response is None:
        release = request(client, "POST", f"{API}/releases", json={
            "tag_name": MEDIA_TAG, "target_commitish": "main", "name": "近五天选题原始素材",
            "body": "内容指纹命名的选题历史素材；不替代作者来源。由选题工作台管理。",
            "draft": False, "prerelease": False, "make_latest": "false"
        }).json()
    else:
        release = response.json()
    require(not release["draft"] and release["tag_name"] == MEDIA_TAG, "历史素材发行标识无效")
    return release, assets(client, release)


def upload(client, release, existing, name, path, label):
    sha, size = digest(path), path.stat().st_size
    current = existing.get(name)
    if current:
        require(current.get("digest") == "sha256:" + sha and current.get("size") == size,
                f"已保存的历史原件 {name} 指纹不同，不能覆盖")
        return current
    endpoint = release["upload_url"].split("{", 1)[0]
    require(endpoint == f"https://uploads.github.com/repos/{REPO}/releases/{release['id']}/assets",
            "历史附件上传地址不匹配")
    mime = mimetypes.guess_type(name)[0] or "application/octet-stream"
    with path.open("rb") as body:
        item = request(client, "POST", endpoint, params={"name": name, "label": label},
                       data=body, headers={"Content-Type": mime}, timeout=(20, 360)).json()
    require(item.get("digest") == "sha256:" + sha and item.get("size") == size,
            "历史附件上传回读指纹不匹配")
    existing[name] = item
    return item


def mirror_archive(client, release, archive, *, mirror=None, source="imported"):
    """Add media once to the shared release, then publish an immutable manifest."""
    archive = Path(archive)
    batch = validate_archive(archive)
    sha = digest(archive)
    match = TAG.fullmatch(release["tag_name"])
    require(match is not None and match[1] == batch["date"] and match[2] == sha[:12],
            "历史发行与选题原件不匹配")
    media, known = mirror or media_release(client)
    release_assets = assets(client, release)
    paths = validate_manifest(batch)
    with tempfile.TemporaryDirectory(prefix="history-upload-") as tmp:
        stage = Path(tmp)
        with ZipFile(archive) as zipped:
            for member, fingerprint in paths.items():
                name = Path(member).name
                current = known.get(name)
                if current is not None:
                    require(current.get("digest") == "sha256:" + fingerprint
                            and current.get("size") == zipped.getinfo(member).file_size,
                            "共享历史素材指纹不匹配")
                    continue
                local = stage / name
                with zipped.open(member) as incoming, local.open("wb") as outgoing:
                    shutil.copyfileobj(incoming, outgoing, 1024 * 1024)
                require(digest(local) == fingerprint, "历史素材解包指纹不匹配")
                upload(client, media, known, name, local, HISTORY_LABEL)
                local.unlink()
            manifest = stage / "manifest.json"
            manifest.write_bytes(zipped.read(MANIFEST))
            upload(client, release, release_assets, manifest.name, manifest, HISTORY_LABEL + ":" + source)
    return batch, (media, known)


def recent_releases(client, now=None):
    found = []
    for page in range(1, 101):
        rows = request(client, "GET", f"{API}/releases", params={"per_page": 100, "page": page}).json()
        require(isinstance(rows, list), "发行记录列表无效")
        for release in rows:
            match = TAG.fullmatch(release.get("tag_name", ""))
            if match and not release.get("draft") and retained(match[1], now):
                found.append(release)
        if len(rows) < 100:
            return sorted(found, key=lambda release: (release["tag_name"][6:16], release["id"]))
    raise ValueError("发行历史分页超限")


def _archive_asset(release):
    found = [asset for asset in release.get("assets", []) if asset.get("name") == "selection.zip"]
    require(len(found) == 1, "历史发行缺少唯一选题原包")
    item = found[0]
    sha = (item.get("digest") or "").removeprefix("sha256:")
    require(re.fullmatch(r"[a-f0-9]{64}", sha) and release["tag_name"].endswith("-" + sha[:12]),
            "历史原包指纹与发行标签不一致")
    require(type(item.get("size")) is int and 0 < item["size"] <= MAX_SITE_BYTES + 1024 * 1024,
            "历史原包大小不符")
    return item, sha


def locate_archive(release, history, candidates):
    item, sha = _archive_asset(release)
    target = history.archives / (sha + ".zip")
    if checked_file(target, sha):
        return target
    for path in candidates:
        if path.is_file() and path.stat().st_size == item["size"] and checked_file(path, sha):
            return path
    return None


def download_archive(client, release, target):
    item, sha = _archive_asset(release)
    result = request(client, "GET", f"{API}/releases/assets/{int(item['id'])}",
                     headers={"Accept": "application/octet-stream"}, stream=True, timeout=(20, 360))
    total = 0
    try:
        with target.open("wb") as output:
            for chunk in result.iter_content(1024 * 1024):
                total += len(chunk)
                require(total <= item["size"], "历史原包下载超过登记大小")
                output.write(chunk)
        require(total == item["size"] and digest(target) == sha, "历史原包下载指纹不匹配")
    finally:
        result.close()
    return target


def backfill(client, history=None, directory=None, now=None):
    """Migrate existing five-day releases without changing their original ZIPs."""
    history = history or SelectionHistory()
    directory = Path(directory) if directory else history.directory.parent
    candidates = list(directory.glob("x-picks-*.zip"))
    mirror = media_release(client)
    records = []
    with tempfile.TemporaryDirectory(prefix="backfill-", dir=history.directory) as tmp:
        for release in recent_releases(client, now):
            archive = locate_archive(release, history, candidates)
            if archive is None:
                archive = download_archive(client, release, Path(tmp) / (release["tag_name"] + ".zip"))
            batch, mirror = mirror_archive(client, release, archive, mirror=mirror, source="imported")
            record = history.record_archive(archive, source="imported", now=now)
            records.append(record)
            print(f"已保存选题历史 · {batch['updated_at']} · {len(batch['items'])} 条", flush=True)
    return records


def read_manifest_asset(client, asset):
    require(asset["name"] == "manifest.json" and 0 < asset.get("size", 0) <= MAX_MANIFEST_BYTES
            and str(asset.get("label", "")).startswith(HISTORY_LABEL + ":"), "历史清单标识无效")
    response = request(client, "GET", f"{API}/releases/assets/{int(asset['id'])}",
                       headers={"Accept": "application/octet-stream"}, timeout=30)
    raw = response.content
    require(len(raw) == asset["size"] and "sha256:" + hashlib.sha256(raw).hexdigest() == asset.get("digest"),
            "历史清单下载指纹不匹配")
    batch = json.loads(raw)
    validate_manifest(batch)
    return batch


def cleanup(client, current_batch, current_tag, history=None, now=None):
    """Remove only labelled mirror assets no retained batch/receipt references.

    The original selection.zip releases and the publisher's durable snapshots
    are never deleted.  A failure here leaves extra backups, not broken history.
    """
    history = history or SelectionHistory()
    referenced = set(validate_manifest(current_batch))
    for release in recent_releases(client, now):
        manifests = [asset for asset in release.get("assets", []) if asset.get("name") == "manifest.json"
                     and str(asset.get("label", "")).startswith(HISTORY_LABEL + ":")]
        if len(manifests) != 1:
            # A migration or another upload may still be preparing this release.
            return
        referenced.update(validate_manifest(read_manifest_asset(client, manifests[0])))
    names = {Path(path).name for path in referenced}
    sent_media = history.directory.parent / "x-picks-publications" / "history-media"
    if sent_media.is_dir():
        names.update(path.name for path in sent_media.iterdir() if ASSET.fullmatch(path.name))
    release, known = media_release(client)
    for name, asset in known.items():
        created = asset.get("created_at")
        old_enough = bool(created and instant(created) < instant(now) - timedelta(days=1))
        if ASSET.fullmatch(name) and asset.get("label") == HISTORY_LABEL and name not in names and old_enough:
            request(client, "DELETE", f"{API}/releases/assets/{int(asset['id'])}")
