"""Upload a validated selection to the authorized GitHub Pages project."""

import argparse
import os
import subprocess
import sys
import time
from pathlib import Path
from zipfile import BadZipFile

import requests

from batch import DAILY_TARGET, digest, require, validate_archive, validate_manifest
from moderation import project_batch

REPO = "csdjk/x-picks-preview"
API = f"https://api.github.com/repos/{REPO}"
WORKFLOW = "pages.yml"
PAGES = "https://csdjk.github.io/x-picks-preview/"


def session():
    environment = {**os.environ, "GIT_TERMINAL_PROMPT": "0", "GCM_INTERACTIVE": "Never"}
    credential = subprocess.run(
        ["git", "credential", "fill"], input="protocol=https\nhost=github.com\nusername=csdjk\n\n",
        capture_output=True, text=True, env=environment, timeout=15
    )
    details = dict(line.split("=", 1) for line in credential.stdout.splitlines() if "=" in line)
    require(credential.returncode == 0 and details.get("password"),
            "Git Credential Manager 尚无 csdjk 凭据")
    client = requests.Session()
    client.headers.update({"Authorization": f"Bearer {details['password']}", "Accept": "application/vnd.github+json",
                           "User-Agent": "x-picks-preview", "X-GitHub-Api-Version": "2022-11-28"})
    user = request(client, "GET", "https://api.github.com/user").json()
    require(user.get("login") == "csdjk", "GitHub 登录账号与部署目标不匹配")
    return client


def request(client, method, url, *, accept_missing=False, timeout=25, **kwargs):
    response = client.request(method, url, timeout=timeout, **kwargs)
    if accept_missing and response.status_code == 404:
        return None
    if not response.ok:
        try:
            problem = response.json().get("message", response.reason)
        except ValueError:
            problem = response.reason
        raise RuntimeError(f"GitHub {response.status_code} {problem}")
    return response


def prepare_release(client, tag, archive, sha):
    url = f"{API}/releases/tags/{tag}"
    existing = request(client, "GET", url, accept_missing=True)
    if existing is None:
        release = request(client, "POST", f"{API}/releases", json={
            "tag_name": tag, "target_commitish": "main", "name": tag, "draft": True,
            "prerelease": False, "make_latest": "false"
        }).json()
    else:
        release = existing.json()
    name = "selection.zip"
    asset = next((asset for asset in release.get("assets", []) if asset["name"] == name), None)
    if asset is None:
        require(release["draft"], "已公开的批次缺少附件包")
        upload = release["upload_url"].split("{", 1)[0]
        require(upload == f"https://uploads.github.com/repos/{REPO}/releases/{release['id']}/assets",
                "GitHub 返回的附件地址不匹配")
        with archive.open("rb") as payload:
            asset = request(client, "POST", upload, params={"name": name}, data=payload,
                            headers={"Content-Type": "application/zip"}, timeout=(20, 360)).json()
    require(asset["size"] == archive.stat().st_size and asset.get("digest") == "sha256:" + sha,
            "上传回读的附件大小或指纹不匹配")
    if release["draft"]:
        release = request(client, "PATCH", f"{API}/releases/{release['id']}", json={"draft": False, "make_latest": "false"}).json()
    return release


def latest_run(client, tag):
    response = request(client, "GET", f"{API}/actions/workflows/{WORKFLOW}/runs",
                       params={"event": "workflow_dispatch", "per_page": 30})
    title = "选题站 · " + tag
    return next((run for run in response.json()["workflow_runs"] if run["display_title"] == title), None)


def matching_site(batch, source_sha=None):
    try:
        response = requests.get(PAGES + "data/latest.json", params={"verify": time.time_ns()}, timeout=12)
        if not response.ok:
            return False
        visible = response.json()
        expected = batch
        if source_sha:
            publication = requests.get(PAGES + "data/publication.json", params={"verify": time.time_ns()}, timeout=12)
            if publication.ok:
                metadata = publication.json()
                if metadata["sha256"] != source_sha or not isinstance(metadata["removed"], list):
                    return False
                expected = project_batch(batch, metadata["removed"])
            elif publication.status_code != 404:
                return False
        if visible != expected:
            return False
        if source_sha:
            from selection_history import retained
            history = requests.get(PAGES + "data/history.json", params={"verify": time.time_ns()}, timeout=12)
            if not history.ok:
                return False
            index = history.json()
            if (not isinstance(index, dict) or index.get("current_edition") != batch["updated_at"]
                    or not isinstance(index.get("entries"), list)):
                return False
            if retained(batch["date"]) and not any(isinstance(entry, dict) and entry.get("id") == source_sha
                                                    for entry in index["entries"]):
                return False
        for path in validate_manifest(visible):
            asset = requests.head(PAGES + path, allow_redirects=True, timeout=12)
            if not asset.ok:
                return False
        return True
    except (requests.RequestException, ValueError, KeyError):
        return False


def deploy(archive, wait, expected_count=DAILY_TARGET, *, backfill_history=False, source="manual"):
    batch = validate_archive(archive)
    require(0 <= expected_count <= DAILY_TARGET and len(batch["items"]) == expected_count,
            f"本次要求 {expected_count} 条，导出包实际 {len(batch['items'])} 条。请补齐后发布。")
    sha = digest(archive)
    tag = f"picks-{batch['date']}-{sha[:12]}"
    from selection_history import SelectionHistory
    import release_history
    history = SelectionHistory()
    history.record_archive(archive, source=source)
    client = session()
    release = prepare_release(client, tag, archive, sha)
    release_history.mirror_archive(client, release, archive, source=source)
    if backfill_history:
        release_history.backfill(client, history)
    run = latest_run(client, tag)
    previous_run_id = None
    if run is None or (run["status"] == "completed"
                       and (run["conclusion"] != "success" or not matching_site(batch, sha))):
        previous_run_id = run["id"] if run else None
        request(client, "POST", f"{API}/actions/workflows/{WORKFLOW}/dispatches",
                json={"ref": "main", "inputs": {"tag": tag, "sha256": sha}})
        run = None
    print(f"已交接 GitHub Actions · {tag}", flush=True)
    end = time.monotonic() + wait
    while time.monotonic() < end:
        if run:
            run = request(client, "GET", f"{API}/actions/runs/{run['id']}").json()
        else:
            candidate = latest_run(client, tag)
            if candidate and candidate["id"] != previous_run_id:
                run = candidate
        if run and run["status"] == "completed":
            if matching_site(batch, sha):
                print(f"已回读上线 · {PAGES}", flush=True)
                try:
                    release_history.cleanup(client, batch, tag, history)
                except (OSError, ValueError, RuntimeError, requests.RequestException) as error:
                    # A cleanup failure must never roll back a verified publication.
                    print(f"历史备份清理稍后重试 · {str(error)[:180]}", flush=True)
                return
            # Another build can supersede the queued Pages job and publish the same source.
            require(run["conclusion"] in {"success", "cancelled"}, f"部署失败 · {run['html_url']}")
        time.sleep(5)
    if wait:
        raise RuntimeError(f"未能核实公开站点已更新 · {run['html_url'] if run else tag}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("archive", type=Path)
    parser.add_argument("--wait-seconds", type=int, default=300)
    parser.add_argument("--expected-count", type=int, choices=range(DAILY_TARGET + 1), default=DAILY_TARGET, metavar=f"0..{DAILY_TARGET}",
                        help=f"每日一期默认须有 {DAILY_TARGET} 条；手工重放历史包可指定原件数")
    parser.add_argument("--backfill-history", action="store_true", help="将最近五天的既有发行包补入可回看的历史")
    parser.add_argument("--source", choices=("manual", "scheduled", "imported"), default="manual")
    args = parser.parse_args()
    try:
        deploy(args.archive, args.wait_seconds, args.expected_count,
               backfill_history=args.backfill_history, source=args.source)
    except (BadZipFile, ValueError, RuntimeError, OSError, subprocess.SubprocessError, requests.RequestException) as error:
        sys.exit(str(error))


if __name__ == "__main__":
    main()
