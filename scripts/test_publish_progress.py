"""Browser-free progress regression tests. The Node child uses in-memory adapters only."""
import json
import re
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from publisher import PROJECT, _BrowserProgress, run_browser


class BrowserProgressTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.seen = []
        self.progress = _BrowserProgress(self.root, self.seen.append)

    def test_absent_empty_partial_utf8_and_malformed_records(self):
        progress = self.progress
        progress.drain()
        progress.path.touch()
        progress.drain()
        progress.path.write_bytes(b'bad json\nnull\n')
        event = {"platform": "x", "state": "preparing", "message": "正在上传"}
        row = json.dumps(event, ensure_ascii=False).encode("utf8")
        with progress.path.open("ab") as file:
            file.write(row[:-3])
            file.flush()
            progress.drain()
            self.assertEqual(self.seen, [])
            file.write(row[-3:] + b"\n")
        progress.drain()
        progress.drain()
        self.assertEqual(self.seen, [event])

    def test_wrong_order_and_duplicate_stdout_never_replay_earlier_states(self):
        progress = self.progress
        first = '{"_progress":1,"platform":"x","state":"preparing"}'
        last = '{"_progress":3,"platform":"x","state":"published"}'
        parallel = '{"_progress":2,"platform":"xhs","state":"preparing"}'
        progress.path.write_text(first + "\n" + last + "\n", encoding="utf8")
        progress.drain()
        for item in [first, parallel, last, parallel]:
            progress.accept(item)
        self.assertEqual(self.seen, [{"platform": "x", "state": "preparing"},
                                     {"platform": "x", "state": "published"},
                                     {"platform": "xhs", "state": "preparing"}])

    def test_independent_attempts_reuse_numbers_without_cross_talk(self):
        second = self.root / "retry"
        second.mkdir()
        other_seen = []
        other = _BrowserProgress(second, other_seen.append)
        for progress, state in [(self.progress, "closed"), (other, "running")]:
            progress.path.write_text(json.dumps({"_progress": 1, "workspace": {"state": state}}) + "\n",
                                     encoding="utf8")
        other.drain()
        self.progress.drain()
        self.assertEqual(other_seen, [{"workspace": {"state": "running"}}])
        self.assertEqual(self.seen, [{"workspace": {"state": "closed"}}])

    def test_legacy_stdout_without_sidecar_or_sequence(self):
        self.progress.accept('{"platform":"x","state":"preparing"}')
        self.progress.accept('{"platform":"x","state":"publishing"}')
        self.assertEqual([e["state"] for e in self.seen], ["preparing", "publishing"])

    @unittest.skipUnless(shutil.which("node"), "Node.js is needed to exercise the JS emitter")
    def test_delayed_cli_output_still_delivers_progress_before_the_adapter_finishes(self):
        # Import before binding the temporary request, so the real CLI entrypoint never runs.
        program = r"""
import fs from 'node:fs';
import {setTimeout as sleep} from 'node:timers/promises';
const {runPublish} = await import(process.argv[1]);
globalThis.xPicksPublishRequest = process.argv[2];
globalThis.xPicksPublishProgress = true;
const request = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const pending = [];
const print = console.log;
console.log = line => pending.push(line);
const task = {tabs: async () => [{label:'p1',targetId:'fake',openedBy:'agent',url:'about:blank'}],
  page: label => ({label})};
const report = await runPublish(request, {
  workspace: async () => ({task, state:{drafts:{}}}),
  control: async () => true, save: async () => true, complete: async () => ({state:'closed'}),
  adapters: {x:{
    prepare: async () => {
      const deadline = Date.now()+4000;
      while (!fs.existsSync(process.argv[3]) && Date.now()<deadline) await sleep(25);
      return fs.existsSync(process.argv[3]) ? {state:'ready'} : {state:'error'};
    },
    publish: async () => ({state:'published'})
  }}
});
for (const line of pending) print(line);
print('PUBLISH_RESULT ' + JSON.stringify(report));
"""
        signal = self.root / "seen"
        real_popen = subprocess.Popen

        def popen(args, **kwargs):
            self.assertEqual(args[0], "offline-test")
            self.assertIn("xPicksPublishProgress=true", args[-1])
            filename = json.loads(re.search(r'xPicksPublishRequest=("[^;]+");', args[-1])[1])
            module = (PROJECT / "scripts/publish_browser.mjs").as_uri()
            return real_popen([shutil.which("node"), "--input-type=module", "-e", program,
                               module, filename, str(signal)], **kwargs)

        def notify(event):
            self.seen.append(event)
            if event.get("state") == "preparing":
                signal.touch()

        data = {"action": "publish", "confirm_publish": True, "workspace_file": str(self.root / "fake.json"),
                "source_nonce": "1" * 32, "draft_key": "test", "platforms": ["x"], "actions": {"x": "publish"},
                "copy": {"x": {"text": "offline fixture"}}, "revisions": {"x": 1},
                "cancel_file": str(self.root / "cancel.json")}
        with patch("publisher.ego_browser", return_value="offline-test"), patch("publisher.subprocess.Popen", popen):
            result = run_browser(data, notify, self.root)
        self.assertEqual(result["platforms"]["x"]["state"], "published")
        self.assertEqual([e.get("state") or e["workspace"]["state"] for e in self.seen],
                         ["running", "preparing", "publishing", "published", "closed"])
        self.assertFalse(any("_progress" in e for e in self.seen))
        self.assertEqual(list(self.root.glob("request-*")), [])


if __name__ == "__main__":
    unittest.main()
