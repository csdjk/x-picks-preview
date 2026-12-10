"""One-use, local submission permit. Not an HTTP route and never called by AI drafting."""
import argparse
import json
from pathlib import Path
from comments_service import Comments, ID


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--root", type=Path, required=True)
    parser.add_argument("--job", required=True)
    parser.add_argument("--token", required=True)
    parser.add_argument("--digest", required=True)
    args = parser.parse_args()
    if not ID.fullmatch(args.job):
        parser.error("任务无效")
    result = Comments(args.root).permit(args.job, args.token, args.digest)
    print(json.dumps(result, ensure_ascii=False), flush=True)


if __name__ == "__main__":
    main()
