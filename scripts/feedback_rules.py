"""Convert verified owner votes into bounded, reproducible topic preferences."""

import argparse
import json
import os
import re
import sqlite3
import tempfile
from collections import defaultdict
from datetime import date, datetime, timedelta
from pathlib import Path

from batch import BEIJING, EVENT, require, timestamp

WINDOW = timedelta(days=30)
EXAMPLE_KEYS = ("id", "value", "topic", "scope", "date", "updated_at")
SCOPES = {"game", "ai", "github", "art"}
REPO = "https://api.github.com/repos/csdjk/x-picks-feedback"
MARKER = "<!-- x-picks-feedback:v1 "


def build_rules(records, now):
    newest = {}
    for vote in records:
        require(isinstance(vote, dict) and all(key in vote for key in EXAMPLE_KEYS), "反馈记录字段不全")
        stamp = timestamp(vote["updated_at"])
        event = vote["id"]
        require(isinstance(event, str) and EVENT.fullmatch(event) and vote["scope"] in SCOPES
                and type(vote["value"]) is int and vote["value"] in {-1, 0, 1}
                and isinstance(vote["topic"], str) and 0 < len(vote["topic"]) <= 110, "反馈记录格式无效")
        if stamp > now or now - stamp > WINDOW:
            continue
        previous = newest.get(event)
        if not previous or (stamp, vote.get("number", 0)) > (
            timestamp(previous["updated_at"]), previous.get("number", 0)
        ):
            newest[event] = vote
    totals = defaultdict(list)
    negatives = []
    positives = []
    for event, vote in sorted(newest.items()):
        if not vote["value"]:
            continue
        feature = (vote["scope"], topic_key(vote["topic"]))
        totals[feature].append(vote["value"])
        (negatives if vote["value"] < 0 else positives).append(event)
    weights = []
    for (scope, topic), votes in sorted(totals.items()):
        likes, dislikes = votes.count(1), votes.count(-1)
        if len(votes) >= 3 and likes != dislikes:
            weight = max(-5, min(5, (likes - dislikes) * 2))
            weights.append({"scope": scope, "topic": topic, "likes": likes, "dislikes": dislikes,
                            "priority_delta": weight})
    return {"as_of": now.isoformat(timespec="seconds"), "window_days": WINDOW.days,
            "likes": positives, "excluded": negatives, "topic_preferences": weights}


def topic_key(topic):
    return re.sub(r"[\s·]+", " ", topic.rsplit("/", 1)[-1]).strip().casefold()


def priority(item, rules):
    if item["id"] in rules["excluded"]:
        return None
    key = (item["scope"], topic_key(item["topic"]))
    bump = next((rule["priority_delta"] for rule in rules["topic_preferences"]
                 if (rule["scope"], rule["topic"]) == key), 0)
    analytics_bump = 0
    if rules.get("analytics"):
        from analytics_service import priority_delta
        analytics_bump = priority_delta(item, rules["analytics"])
    return item["score"] + bump + analytics_bump


def parse_issue(issue):
    body = issue.get("body")
    author = issue.get("user") or {}
    if not isinstance(body, str) or "pull_request" in issue or author.get("login") != "csdjk":
        return None
    metadata = body.partition("\n")[0].strip()
    if not metadata.startswith(MARKER) or not metadata.endswith(" -->") or len(metadata) > 1200:
        return None
    try:
        data = json.loads(metadata[len(MARKER):-4])
    except ValueError:
        return None
    if (not isinstance(data, dict) or not isinstance(data.get("id"), str) or not EVENT.fullmatch(data["id"])
            or type(data.get("value")) is not int or data["value"] not in {-1, 1}):
        return None
    created_day = timestamp(issue["created_at"]).date()
    edition = data.get("date", created_day.isoformat())
    try:
        day = date.fromisoformat(edition)
        if day.isoformat() != edition or day > created_day:
            return None
    except (TypeError, ValueError):
        return None
    record = {"id": data["id"], "value": data["value"] if issue["state"] == "open" else 0,
              "date": edition, "updated_at": issue["created_at"], "number": issue["number"]}
    if "scope" in data or "topic" in data:
        scope, topic = data.get("scope"), data.get("topic")
        if (not isinstance(scope, str) or scope not in SCOPES
                or not isinstance(topic, str) or not 0 < len(topic) <= 110):
            return None
        record.update(scope=scope, topic=topic)
    return record


def observed_vote(connection, record):
    # Old forms contain only the edition date. Never attribute them to a later observation.
    edition = datetime.fromisoformat(record["date"]).replace(tzinfo=BEIJING)
    end = (edition + timedelta(days=1)).isoformat()
    current = connection.execute("""
        SELECT json_extract(data, '$.scope'), json_extract(data, '$.topic')
        FROM pick_observations
        WHERE event = :id AND julianday(observed) < julianday(:end)
          AND julianday(observed) <= julianday(:updated_at)
          AND json_extract(data, '$.scope') IN ('game', 'ai', 'github', 'art')
          AND json_type(data, '$.topic') = 'text' AND length(json_extract(data, '$.topic')) BETWEEN 1 AND 110
          AND (:topic IS NULL OR (json_extract(data, '$.scope') = :scope AND json_extract(data, '$.topic') = :topic))
        ORDER BY julianday(observed) DESC, id DESC LIMIT 1
    """, {"topic": None, "scope": None, **record, "end": end}).fetchone()
    if current:
        scope, topic = current
        return {**record, "scope": scope, "topic": topic}
    return None


def fetch_records(workspace, now):
    from publish_pages import request, session

    client = session()
    repo = request(client, "GET", REPO).json()
    require(repo["private"] and repo["owner"]["login"] == "csdjk", "反馈仓库身份或私有设置不匹配")
    result = []
    db = workspace / "发布记录.sqlite3"
    with sqlite3.connect(db.as_uri() + "?mode=ro", uri=True) as connection:
        for page in range(1, 51):
            response = request(client, "GET", REPO + "/issues", params={
                "page": page, "per_page": 100, "state": "all", "creator": "csdjk",
                "since": (now - WINDOW).isoformat(timespec="seconds")
            })
            for issue in response.json():
                record = parse_issue(issue)
                if not record:
                    continue
                vote = observed_vote(connection, record)
                if vote:
                    result.append(vote)
            if "next" not in response.links:
                return result
    raise ValueError("反馈数量超出本次读取窗口")


def write_rules(output, rules):
    output.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=output.parent, mode="w", encoding="utf-8", delete=False) as stream:
        temporary = Path(stream.name)
        json.dump(rules, stream, ensure_ascii=False, indent=2)
        stream.write("\n")
    try:
        os.replace(temporary, output)
    finally:
        temporary.unlink(missing_ok=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--input", type=Path, help="用于本地验收的反馈 JSON")
    parser.add_argument("--workspace", type=Path, default=Path(__file__).resolve().parents[2])
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    try:
        now = datetime.now(BEIJING)
        records = (json.loads(args.input.read_text(encoding="utf-8")) if args.input
                   else fetch_records(args.workspace.resolve(), now))
        rules = build_rules(records, now)
        write_rules(args.output, rules)
        print(json.dumps(rules, ensure_ascii=False))
    except (OSError, RuntimeError, ValueError, KeyError, sqlite3.Error) as error:
        parser.exit(1, f"未更新反馈规则：{error}\n")


if __name__ == "__main__":
    main()
