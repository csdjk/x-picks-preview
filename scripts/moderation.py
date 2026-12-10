"""Rebuild Pages from a verified source release and immutable owner confirmations."""

import argparse
import base64
import copy
import json
import hashlib
import os
import re
import subprocess
import tempfile
import time
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import Request, urlopen

from batch import EVENT, MANIFEST, MAX_MANIFEST_BYTES, digest, require, timestamp, validate_archive, validate_manifest
from media_sizes import embed_media_sizes
from selection_history import HISTORY_LABEL, MEDIA_TAG, retained, write_public_index

OWNER = "csdjk"
REPO = f"{OWNER}/x-picks-preview"
BRANCH = "x-picks-pages-state"
FILE = "publication.json"
PUBLIC = "https://csdjk.github.io/x-picks-preview/"
MARKER = "<!-- x-picks-remove:v1 "
TAG = re.compile(r"picks-(\d{4}-\d{2}-\d{2})-([0-9a-f]{12})")


def removal_target(body):
    if not isinstance(body, str):
        return None
    line = body.partition("\n")[0].strip()
    if not line.startswith(MARKER) or not line.endswith(" -->") or len(line) > 350:
        return None
    try:
        fields = json.loads(line[len(MARKER):-4])
    except ValueError:
        return None
    if not isinstance(fields, dict) or set(fields) != {"date", "id"}:
        return None
    event = fields["id"]
    if isinstance(event, str) and EVENT.fullmatch(event) and isinstance(fields["date"], str) and re.fullmatch(r"\d{4}-\d{2}-\d{2}", fields["date"]):
        return event
    return None


def owner_action(event):
    issue = event.get("issue") or {}
    if (event.get("repository", {}).get("full_name") != REPO or event.get("sender", {}).get("login") != OWNER
            or issue.get("user", {}).get("login") != OWNER or "pull_request" in issue):
        return None
    action = event.get("action")
    if action not in {"opened", "closed", "reopened"}:
        return None
    target = removal_target(issue.get("body")) if action == "opened" else None
    if action == "opened" and target is None:
        return None
    return str(int(issue["number"])), target


def update_removal(state, number, target, transition):
    previous = state["issues"].get(number, {})
    bound = previous.get("target")
    # A later issue edit can never change the target bound by the original opened event.
    if target is not None:
        require(not bound or bound == target, "同一管理单的初始选题不一致")
        bound = target
    serial, active = transition
    if previous.get("serial", -1) > serial:
        serial, active = previous["serial"], previous["active"]
    state["issues"][number] = {"target": bound, "serial": serial, "active": active}


def removed_ids(state):
    return sorted({item["target"] for item in state["issues"].values() if item["target"] and item["active"]})


def project_batch(batch, removed):
    blocked = set(removed)
    return {**batch, "items": [item for item in batch["items"] if item["id"] not in blocked]}


def promote(state, candidate):
    current = state["source"]
    def order(source):
        return timestamp(source["updated_at"]), source["release_id"]
    if current is None or order(candidate) > order(current):
        state["source"] = candidate


def gh_api(path, *, method="GET", payload=None, allowed=()):
    args = ["gh", "api", "--method", method, f"repos/{REPO}/{path}"]
    if payload is not None:
        args += ["--input", "-"]
    result = subprocess.run(args, input=json.dumps(payload) if payload is not None else None,
                            capture_output=True, text=True, encoding="utf-8", timeout=90)
    if result.returncode:
        match = re.search(r"\(HTTP (\d{3})\)", result.stderr)
        code = int(match[1]) if match else 0
        if code in allowed:
            return code, None
        raise RuntimeError(f"GitHub {method} {path.split('?')[0]} 失败 (HTTP {code})")
    return 200, json.loads(result.stdout) if result.stdout.strip() else None


def read_state():
    _, obj = gh_api(f"contents/{FILE}?ref={BRANCH}", allowed=(404,))
    if obj is None:
        return None, {"version": 1, "source": None, "issues": {}}
    state = json.loads(base64.b64decode(obj["content"]))
    require(state.get("version") == 1 and isinstance(state.get("issues"), dict), "管理状态格式错误")
    return obj["sha"], state


def ensure_branch():
    _, ref = gh_api(f"git/ref/heads/{BRANCH}", allowed=(404,))
    if ref is None:
        _, main = gh_api("git/ref/heads/main")
        gh_api("git/refs", method="POST", payload={"ref": f"refs/heads/{BRANCH}", "sha": main["object"]["sha"]},
               allowed=(422,))  # Another simultaneous first run may create the same ref.


def change_state(change):
    ensure_branch()
    for attempt in range(8):
        sha, state = read_state()
        revised = copy.deepcopy(state)
        change(revised)
        if revised == state:
            return state
        raw = (json.dumps(revised, ensure_ascii=False, sort_keys=True, separators=(",", ":")) + "\n").encode()
        payload = {"branch": BRANCH, "message": "同步选题站发布状态", "content": base64.b64encode(raw).decode()}
        if sha:
            payload["sha"] = sha
        code, _ = gh_api(f"contents/{FILE}", method="PUT", payload=payload, allowed=(409, 422))
        if code == 200:
            return revised
        time.sleep(min(0.25 * (attempt + 1), 2))
    raise RuntimeError("管理状态正被并发更新，请重跑此工作流")


def owner_transition(number):
    latest = (0, True)
    changed_at = ""
    for page in range(1, 1001):
        _, events = gh_api(f"issues/{number}/events?per_page=100&page={page}")
        for event in events:
            action = event.get("event")
            if action in {"closed", "reopened"} and (event.get("actor") or {}).get("login") == OWNER:
                if int(event["id"]) > latest[0]:
                    latest = (int(event["id"]), action == "reopened")
                    changed_at = event["created_at"]
        if len(events) < 100:
            return latest, changed_at
    raise RuntimeError("管理单事件分页超限")


def validate_tag(tag, sha):
    match = TAG.fullmatch(tag)
    require(match and re.fullmatch(r"[0-9a-f]{64}", sha) and match[2] == sha[:12], "发行标签或 SHA-256 不匹配")
    return match[1]


def release_source(release, directory, *, expected=None, site=None):
    tag = release["tag_name"]
    assets = [item for item in release.get("assets", []) if item["name"] == "selection.zip"]
    require(not release["draft"] and len(assets) == 1, "已公开的发行包缺少唯一 selection.zip")
    sha = (assets[0].get("digest") or "").removeprefix("sha256:")
    day = validate_tag(tag, sha)
    require(expected is None or sha == expected, "发行附件指纹与指定值不同")
    archive = directory / (tag + ".zip")
    if not archive.is_file():
        subprocess.run(["gh", "release", "download", tag, "--repo", REPO, "--pattern", "selection.zip",
                        "--output", str(archive)], check=True, timeout=900)
    require(digest(archive) == sha, "下载的发行包 SHA-256 不匹配")
    batch = validate_archive(archive, site)
    require(batch["date"] == day, "发行日期与清单不匹配")
    return {"tag": tag, "sha256": sha, "updated_at": batch["updated_at"], "release_id": release["id"]}, archive, batch


def online_manifest():
    request = Request(PUBLIC + "data/latest.json?bootstrap=" + str(time.time_ns()), headers={"Cache-Control": "no-cache"})
    try:
        with urlopen(request, timeout=25) as response:
            manifest = json.load(response)
    except HTTPError as error:
        if error.code == 404:
            return None
        raise
    validate_manifest(manifest)
    return manifest


def bootstrap(directory, live):
    # Prior Pages versions did not publish their tag. Require an exact full-manifest match.
    prefix = "picks-" + live["date"] + "-"
    for page in range(1, 1001):
        _, releases = gh_api(f"releases?per_page=100&page={page}")
        for release in releases:
            if not release["draft"] and TAG.fullmatch(release["tag_name"]) and release["tag_name"].startswith(prefix):
                source, _, batch = release_source(release, directory)
                if batch == live:
                    return source
        if len(releases) < 100:
            break
    raise RuntimeError("无法将旧版在线清单对应到已验证的发行包，须先提交当前批次")


def register(event, directory, tag="", sha=""):
    if tag:
        validate_tag(tag, sha)
        _, release = gh_api("releases/tags/" + tag)
        source, _, _ = release_source(release, directory, expected=sha)
        if read_state()[1]["source"] is None:
            live = online_manifest()
            if live is not None and timestamp(live["updated_at"]) >= timestamp(source["updated_at"]):
                baseline = bootstrap(directory, live)
                change_state(lambda state: promote(state, baseline))
        change_state(lambda state: promote(state, source))
        return True
    operation = owner_action(event)
    if operation is None:
        return False
    number, target = operation
    # Closures may finish before registration of the opened event. Keep their serial even in that case.
    transition, changed_at = owner_transition(number)
    if event["action"] != "opened":
        for _ in range(3):
            if changed_at and timestamp(changed_at) >= timestamp(event["issue"]["updated_at"]):
                break
            time.sleep(2)
            transition, changed_at = owner_transition(number)
        require(changed_at and timestamp(changed_at) >= timestamp(event["issue"]["updated_at"]),
                "GitHub 尚未返回本次站主操作的时间线，请重跑本次管理工作流")
    state = change_state(lambda state: update_removal(state, number, target, transition))
    if not state["issues"][number]["target"]:
        return False
    if state["source"] is None:
        live = online_manifest()
        if live is None:
            return False
        source = bootstrap(directory, live)
        change_state(lambda current: promote(current, source))
    return True


def render_history(site, current, *, now=None, removed=()):
    """Keep the current Pages payload small; original history media lives in Releases."""
    releases = []
    for page in range(1, 101):
        _, rows = gh_api(f"releases?per_page=100&page={page}")
        require(isinstance(rows, list), "历史发行列表无效")
        for release in rows:
            match = TAG.fullmatch(release.get("tag_name", ""))
            if match and not release.get("draft") and retained(match[1], now):
                releases.append(release)
        if len(rows) < 100:
            break
    else:
        raise ValueError("历史发行列表分页超限")
    manifests = []
    for release in releases:
        assets = [asset for asset in release.get("assets", []) if asset.get("name") == "manifest.json"
                  and str(asset.get("label", "")).startswith(HISTORY_LABEL + ":")]
        if not assets:  # Pre-history releases can be migrated with --backfill-history.
            continue
        require(len(assets) == 1, "历史发行清单不唯一")
        asset = assets[0]
        require(0 < asset.get("size", 0) <= MAX_MANIFEST_BYTES, "历史清单超出大小限制")
        result = subprocess.run(["gh", "api", f"repos/{REPO}/releases/assets/{int(asset['id'])}",
                                 "-H", "Accept: application/octet-stream"],
                                capture_output=True, timeout=90)
        require(result.returncode == 0, "历史清单下载失败")
        raw = result.stdout
        require(len(raw) == asset["size"]
                and "sha256:" + hashlib.sha256(raw).hexdigest() == asset.get("digest"), "历史清单指纹不一致")
        batch = json.loads(raw)
        validate_manifest(batch)
        package = [part for part in release.get("assets", []) if part.get("name") == "selection.zip"]
        require(len(package) == 1, "历史发行缺少选题原包")
        sha = (package[0].get("digest") or "").removeprefix("sha256:")
        require(validate_tag(release["tag_name"], sha) == batch["date"], "历史清单日期与发行不同")
        manifests.append((project_batch(batch, removed), sha, asset["label"].split(":", 1)[1]))
    if manifests:
        _, mirror = gh_api("releases/tags/" + MEDIA_TAG)
        known = {}
        for page in range(1, 101):
            _, assets = gh_api(f"releases/{int(mirror['id'])}/assets?per_page=100&page={page}")
            require(isinstance(assets, list), "历史素材列表无效")
            known.update({asset["name"]: asset for asset in assets})
            if len(assets) < 100:
                break
        else:
            raise ValueError("历史素材列表分页超限")
        for batch, _, _ in manifests:
            for name, sha in validate_manifest(batch).items():
                asset = known.get(Path(name).name, {})
                require(asset.get("digest") == "sha256:" + sha, "历史素材镜像缺失或指纹不同")
    return write_public_index(site, manifests, current_edition=current["updated_at"], now=now)


def render(directory, site):
    _, state = read_state()
    source = state["source"]
    require(source is not None, "还没有可发布的来源批次")
    _, release = gh_api("releases/tags/" + source["tag"])
    actual, _, batch = release_source(release, directory, expected=source["sha256"], site=site)
    require(actual == source, "当前批次与登记的来源不同")
    removed = removed_ids(state)
    projection = project_batch(batch, removed)
    retained = validate_manifest(projection)
    for asset in validate_manifest(batch).keys() - retained.keys():
        (site / asset).unlink()
    embed_media_sizes(site, retained)
    (site / MANIFEST).write_text(json.dumps(projection, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    (site / "data/publication.json").write_text(json.dumps({"sha256": source["sha256"], "removed": removed}), encoding="utf-8")
    history = render_history(site, projection, removed=removed)
    print(f"近五天选题历史 {len(history['entries'])} 批")
    print(f"当前批次 {source['tag']}，可见 {len(projection['items'])} 条，素材 {len(retained)} 个")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=("register", "render"))
    parser.add_argument("--site", type=Path, default=Path("site"))
    args = parser.parse_args()
    with tempfile.TemporaryDirectory() as tmp:
        if args.command == "register":
            event = json.loads(Path(os.environ["GITHUB_EVENT_PATH"]).read_text(encoding="utf-8"))
            refresh = register(event, Path(tmp), os.getenv("RELEASE_TAG", ""), os.getenv("EXPECTED_SHA", ""))
            with open(os.environ["GITHUB_OUTPUT"], "a", encoding="utf-8") as output:
                print("refresh=" + str(refresh).lower(), file=output)
        else:
            render(Path(tmp), args.site)


if __name__ == "__main__":
    main()
