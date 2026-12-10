import assert from 'node:assert/strict';
import {mkdtemp, readFile, writeFile, rm, mkdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {openTaskWorkspace, saveTaskWorkspace, finishTaskWorkspace, cleanupTaskWorkspace, hasTaskControl} from './task_space.mjs';

async function fixture(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'xpicks-lifecycle-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const filename = path.join(dir, 'workspace.json');
  const spaces = new Map(), calls = [];
  let serial = 100, nonce = 0;
  function addSpace(name, ownership = 'agent', initial = []) {
    const entry = {id: ++serial, name, ownership, profileId: 'default',
      pages: initial, get recentTabTitles() {return this.pages.map(page => page.title);}};
    const task = {spaceId: entry.id, name,
      async tabs() {return entry.pages;},
      async handOff() {calls.push(['handoff', entry.id]); entry.ownership = 'agentDelegatedToUser';},
      async finish({keep}) {
        calls.push(['finish', entry.id, keep]);
        assert.deepEqual(keep, []);
        if (entry.finishError) throw new Error('EGO_CONNECTION_ERROR');
        entry.pages = entry.pages.filter(page => page.openedBy === 'user' || page.openedBy === 'unknown');
        if (entry.pages.length) entry.ownership = 'user';
        else spaces.delete(entry.id);
      }};
    entry.task = task;
    spaces.set(entry.id, entry);
    return entry;
  }
  const source = addSpace('My source Space', 'user', [
    {title: '', url: 'https://csdjk.github.io/x-picks-preview/', openedBy: 'user'},
    {title: 'Unrelated work', url: 'https://example.com/work', openedBy: 'user'}
  ]);
  const other = addSpace('Unrelated agent work', 'agent', [{title: 'Other task', openedBy: 'agent'}]);
  const control = (id, ownership, method) => {
    calls.push([method, id]);
    const entry = spaces.get(id);
    assert.equal(entry.ownership, ownership);
    entry.ownership = 'agent';
    return entry.task;
  };
  for (const [name, fn] of Object.entries({
    async listTaskSpaces() {return [...spaces.values()];},
    async taskSpace(nameOrId, options) {
      calls.push(['taskSpace', nameOrId]);
      if (typeof nameOrId === 'number') assert.equal(options, undefined, 'existing Space keeps its bound profile');
      else assert.deepEqual(options, {profileId: source.profileId}, 'new task uses the verified source profile');
      const entry = typeof nameOrId === 'number' ? spaces.get(nameOrId)
        : [...spaces.values()].find(item => item.name === nameOrId);
      if (entry) {assert.equal(entry.ownership, 'agent'); return entry.task;}
      assert.equal(typeof nameOrId, 'string', 'numeric recovery must not create a Space');
      const created = addSpace(nameOrId, 'agent', [{label: 'p1', url: 'about:blank', title: '', openedBy: 'agent'}]);
      created.profileId = options.profileId;
      return created.task;
    },
    async claimTaskSpace(id) {return control(id, 'user', 'claim');},
    async takeOverTaskSpace(id) {return control(id, 'agentDelegatedToUser', 'takeover');}
  })) {
    globalThis[name] = fn;
    t.after(() => {delete globalThis[name];});
  }
  function data(key = 'pick') {
    const source_nonce = (++nonce).toString(16).padStart(32, '0');
    source.pages[0].title = 'X 每日选题 · ' + source_nonce;
    source.pages[0].url = 'https://csdjk.github.io/x-picks-preview/?pick=' + key;
    return {workspace_file: filename, draft_key: '2026-12-10/' + key + '/edition', source_nonce};
  }
  return {dir, filename, spaces, source, other, calls, data, addSpace,
    read: async () => JSON.parse(await readFile(filename, 'utf8'))};
}

test('automatic completion closes only its dedicated Space and retains local drafts and submission locks', async t => {
  const f = await fixture(t);
  const sourcePages = structuredClone(f.source.pages);
  const data = f.data(), {task, state} = await openTaskWorkspace(data);
  assert.notEqual(state.id, f.source.id);
  assert.notEqual(state.id, f.other.id);
  assert.equal(f.source.ownership, 'agentDelegatedToUser');
  assert.deepEqual(f.source.pages[1], sourcePages[1]);
  assert.ok(f.calls.findIndex(call => call[0] === 'handoff' && call[1] === f.source.id)
    < f.calls.findIndex(call => call[0] === 'taskSpace'));
  assert.equal(await hasTaskControl(state), true);
  state.drafts[data.draft_key + '/x'] = {target: 'prepared-tab', ready: true, expected_text: 'Text\n\nLink',
    media_file: 'C:\\media\\video.mp4', submission_started: true};
  const result = await finishTaskWorkspace(task, state);
  assert.deepEqual(result, {state: 'closed'});
  assert.equal(f.spaces.has(state.id), false);
  assert.equal(f.spaces.has(f.source.id), true);
  assert.equal(f.spaces.has(f.other.id), true);
  assert.deepEqual(f.calls.filter(call => call[0] === 'finish'), [['finish', state.id, []]]);
  const record = await f.read();
  assert.equal(record.taskSpaces[state.key].phase, 'closed');
  assert.equal(record.taskSpaces[state.key].drafts[data.draft_key + '/x'].submission_started, true);
  assert.equal(record.taskSpaces[state.key].drafts[data.draft_key + '/x'].expected_text, 'Text\n\nLink');
  assert.equal(record.sourceSpaces, undefined);
});

test('50 completed jobs leave no temporary Spaces or tabs in the source', async t => {
  const f = await fixture(t);
  for (let n = 0; n < 50; n++) {
    const {task, state} = await openTaskWorkspace(f.data('pick-' + n));
    assert.equal((await finishTaskWorkspace(task, state)).state, 'closed');
  }
  assert.deepEqual([...f.spaces.keys()], [f.source.id, f.other.id]);
  assert.equal(f.source.pages.length, 2);
  assert.equal(Object.keys((await f.read()).taskSpaces).length, 50);
});

test('closed-job retry creates a new Space with the same durable anti-duplicate locks', async t => {
  const f = await fixture(t);
  const first = await openTaskWorkspace(f.data());
  first.state.drafts.x = {submission_started: true, published: true, url: 'https://x.com/example/status/42'};
  await finishTaskWorkspace(first.task, first.state);
  const second = await openTaskWorkspace(f.data());
  assert.notEqual(second.state.id, first.state.id);
  assert.notEqual(second.state.name, first.state.name);
  assert.deepEqual(second.state.drafts, first.state.drafts);
  await finishTaskWorkspace(second.task, second.state);
});

test('manual review and login hand off unfinished work; a fresh verified click resumes only that job', async t => {
  const f = await fixture(t);
  const first = await openTaskWorkspace(f.data());
  const result = await finishTaskWorkspace(first.task, first.state, {mode: 'handoff', reason: '请先登录'});
  assert.deepEqual(result, {state: 'waiting_user', message: '请先登录'});
  assert.equal(f.spaces.get(first.state.id).ownership, 'agentDelegatedToUser');
  assert.equal(f.calls.filter(call => call[0] === 'finish').length, 0);
  assert.equal(await hasTaskControl(first.state), false);
  const second = await openTaskWorkspace(f.data());
  assert.equal(second.state.id, first.state.id);
  assert.equal(await hasTaskControl(second.state), true);
  assert.ok(f.calls.some(call => call[0] === 'takeover' && call[1] === first.state.id));
});

test('live user takeover prevents automatic close, even though the old task handle still exists', async t => {
  const f = await fixture(t);
  const {task, state} = await openTaskWorkspace(f.data());
  f.spaces.get(state.id).ownership = 'user';
  assert.equal(await hasTaskControl(state), false);
  assert.equal((await finishTaskWorkspace(task, state)).state, 'waiting_user');
  assert.equal(f.calls.filter(call => call[0] === 'finish').length, 0);
  assert.equal(f.spaces.has(state.id), true);
});

test('protected user and unknown tabs remain visible and prevent claiming completion', async t => {
  const f = await fixture(t);
  const {task, state} = await openTaskWorkspace(f.data());
  const entry = f.spaces.get(state.id);
  entry.pages.push({title: 'User page', openedBy: 'user'}, {title: 'Unknown', openedBy: 'unknown'});
  assert.equal((await finishTaskWorkspace(task, state)).state, 'waiting_user');
  assert.equal(entry.pages.length, 2);
  assert.equal((await f.read()).taskSpaces[state.key].phase, 'waiting_user');
});

test('recovery closes only the recorded agent-owned task and does not verify or claim the source', async t => {
  const f = await fixture(t);
  const data = f.data(), {state} = await openTaskWorkspace(data);
  f.calls.length = 0;
  f.source.pages[0].title = 'The source no longer has a nonce';
  assert.deepEqual(await cleanupTaskWorkspace({workspace_file: f.filename, draft_key: data.draft_key}), {state: 'closed'});
  assert.deepEqual(f.calls.filter(call => call[0] === 'taskSpace'), [['taskSpace', state.id]]);
  assert.equal(f.calls.some(call => ['claim', 'takeover', 'handoff'].includes(call[0])), false);
  assert.equal(f.spaces.has(f.other.id), true);
});

test('recovery never takes over a manual review, login, or externally controlled Space', async t => {
  const f = await fixture(t);
  const data = f.data(), {task, state} = await openTaskWorkspace(data);
  await finishTaskWorkspace(task, state, {mode: 'handoff', reason: 'Check your draft'});
  f.calls.length = 0;
  assert.equal((await cleanupTaskWorkspace(data)).state, 'waiting_user');
  assert.deepEqual(f.calls, []);
  f.spaces.get(state.id).ownership = 'otherAgent';
  assert.equal((await cleanupTaskWorkspace(data)).state, 'cleanup_pending');
  assert.deepEqual(f.calls, []);
});

test('ownership metadata must exactly match the durable job and Space identity', async t => {
  const f = await fixture(t);
  const data = f.data(), {task, state} = await openTaskWorkspace(data);
  const entry = f.spaces.get(state.id);
  entry.name = 'A renamed unrelated Space';
  f.calls.length = 0;
  assert.equal(await hasTaskControl(state), false);
  assert.equal((await finishTaskWorkspace(task, state)).state, 'cleanup_pending');
  assert.equal((await cleanupTaskWorkspace(data)).state, 'cleanup_pending');
  assert.deepEqual(f.calls, []);
  assert.equal(f.spaces.has(state.id), true);
  entry.name = state.name;
  state.record.taskSpaces[state.key].sourceId = state.id;
  assert.equal(await hasTaskControl(state), false);
  assert.equal((await finishTaskWorkspace(task, state)).state, 'cleanup_pending');
});

test('a crash between Space creation and ID persistence is recoverable by the unique owned name', async t => {
  const f = await fixture(t);
  const data = f.data(), {state} = await openTaskWorkspace(data);
  const record = await f.read();
  record.taskSpaces[state.key].id = null;
  record.taskSpaces[state.key].phase = 'creating';
  await writeFile(f.filename, JSON.stringify(record));
  f.calls.length = 0;
  assert.equal((await cleanupTaskWorkspace(data)).state, 'closed');
  assert.deepEqual(f.calls.filter(call => call[0] === 'taskSpace'), [['taskSpace', state.id]]);
});

test('old source records and user tabs stay untouched while same-job submission locks migrate', async t => {
  const f = await fixture(t);
  const data = f.data();
  const old = {sourceSpaces: {[f.source.id]: {profileId: 'default', drafts: {
    [data.draft_key + '/x']: {target: 'old-user-tab', submission_started: true, ready: true},
    [data.draft_key + '/xiaohongshu']: {target: 'old-user-tab-2', published: true, url: 'https://example.com/receipt'},
    '2026-12-10/other/edition/x': {target: 'unrelated', submission_started: true},
    [data.draft_key + '/unsubmitted']: {target: 'old-unsubmitted', ready: true}
  }}}};
  await writeFile(f.filename, JSON.stringify(old));
  const {state} = await openTaskWorkspace(data);
  assert.deepEqual((await f.read()).sourceSpaces, old.sourceSpaces);
  assert.equal(state.drafts[data.draft_key + '/x'].submission_started, true);
  assert.equal(state.drafts[data.draft_key + '/x'].target, undefined);
  assert.equal(state.drafts[data.draft_key + '/x'].ready, false);
  assert.equal(state.drafts[data.draft_key + '/xiaohongshu'].published, true);
  assert.deepEqual(Object.keys(state.drafts).sort(), [data.draft_key + '/x', data.draft_key + '/xiaohongshu'].sort());
  assert.equal(f.source.pages.length, 2);
});

test('a cleanup transport error preserves persisted results and reports cleanup pending', async t => {
  const f = await fixture(t);
  const {task, state} = await openTaskWorkspace(f.data());
  state.drafts.x = {published: true, url: 'https://x.com/example/status/7'};
  f.spaces.get(state.id).finishError = true;
  assert.equal((await finishTaskWorkspace(task, state)).state, 'cleanup_pending');
  const item = (await f.read()).taskSpaces[state.key];
  assert.equal(item.drafts.x.published, true);
  assert.equal(item.phase, 'cleanup_pending');
  assert.equal(f.spaces.has(state.id), true);
});

test('failure to persist results prevents destructive Space closure', async t => {
  const f = await fixture(t);
  const {task, state} = await openTaskWorkspace(f.data());
  await mkdir(f.filename + '.tmp');
  assert.equal((await finishTaskWorkspace(task, state)).state, 'cleanup_pending');
  assert.equal(f.calls.filter(call => call[0] === 'finish').length, 0);
  assert.equal(f.spaces.has(state.id), true);
});

test('corrupt records fail closed and cannot create or remove a Space during recovery', async t => {
  const f = await fixture(t);
  const data = f.data();
  await writeFile(f.filename, '{broken');
  f.calls.length = 0;
  assert.equal((await cleanupTaskWorkspace(data)).state, 'cleanup_pending');
  assert.deepEqual(f.calls, []);
  assert.equal(f.spaces.size, 2);
  await assert.rejects(openTaskWorkspace(data), /记录已损坏/);
  assert.deepEqual(f.calls, []);
});

test('state from another job cannot persist or report control', async t => {
  const f = await fixture(t);
  const {state} = await openTaskWorkspace(f.data());
  state.draftKey += '/wrong-job';
  assert.equal(await hasTaskControl(state), false);
  await assert.rejects(saveTaskWorkspace(f.filename, state), /归属不匹配/);
});

test('handoff never issues browser control for unknown, inactive, or unassigned ownership', async t => {
  const f = await fixture(t);
  const {task, state} = await openTaskWorkspace(f.data());
  for (const [ownership, expected] of [
    ['otherAgent', 'cleanup_pending'], ['inactive', 'waiting_user'], ['unassigned', 'waiting_user'],
    ['user', 'waiting_user'], ['agentDelegatedToUser', 'waiting_user']
  ]) {
    f.spaces.get(state.id).ownership = ownership;
    f.calls.length = 0;
    assert.equal((await finishTaskWorkspace(task, state, {mode: 'handoff'})).state, expected);
    assert.deepEqual(f.calls, [], ownership + ' must not be controlled');
  }
});

test('invalid recorded ownership reports pending instead of falsely claiming the Space is closed', async t => {
  const f = await fixture(t);
  const data = f.data(), {state} = await openTaskWorkspace(data);
  const record = await f.read();
  record.taskSpaces[state.key].owner = 'another-tool';
  await writeFile(f.filename, JSON.stringify(record));
  f.calls.length = 0;
  assert.equal((await cleanupTaskWorkspace(data)).state, 'cleanup_pending');
  assert.deepEqual(f.calls, []);
  assert.equal(f.spaces.has(state.id), true);
});

test('recovery reports a browser connection error without issuing cleanup calls', async t => {
  const f = await fixture(t);
  const data = f.data();
  await openTaskWorkspace(data);
  globalThis.listTaskSpaces = async () => {throw new Error('offline');};
  f.calls.length = 0;
  assert.equal((await cleanupTaskWorkspace(data)).state, 'cleanup_pending');
  assert.deepEqual(f.calls, []);
});

test('a previous job Space used as the new source is preserved and never reused for editing', async t => {
  const f = await fixture(t);
  const first = await openTaskWorkspace(f.data());
  first.state.drafts.x = {submission_started: true};
  await finishTaskWorkspace(first.task, first.state, {mode: 'handoff'});
  const data = f.data();
  f.source.pages[0].title = 'Original unrelated tool page';
  const sourceNow = f.spaces.get(first.state.id);
  sourceNow.pages.push({title: 'X 每日选题 · ' + data.source_nonce,
    url: 'https://csdjk.github.io/x-picks-preview/?pick=pick', openedBy: 'user'});
  const next = await openTaskWorkspace(data);
  assert.notEqual(next.state.id, sourceNow.id);
  assert.equal(next.state.sourceId, sourceNow.id);
  assert.equal(sourceNow.ownership, 'agentDelegatedToUser');
  assert.equal(next.state.drafts.x.submission_started, true);
  assert.equal((await finishTaskWorkspace(next.task, next.state)).state, 'closed');
  assert.equal(f.spaces.has(sourceNow.id), true);
  assert.equal(sourceNow.pages.length, 2);
});

test('closure waits for the asynchronously updated Space index instead of inventing protected user tabs', async t => {
  const f = await fixture(t);
  const {task, state} = await openTaskWorkspace(f.data());
  const stale = {...f.spaces.get(state.id), ownership: 'user'};
  const list = globalThis.listTaskSpaces;
  let delayedReads = 0;
  globalThis.listTaskSpaces = async () => {
    const entries = await list();
    if (f.calls.some(call => call[0] === 'finish') && delayedReads++ < 3) return [...entries, stale];
    return entries;
  };
  assert.deepEqual(await finishTaskWorkspace(task, state), {state: 'closed'});
  assert.ok(delayedReads >= 4, 'observed the index after its delayed removal');
  assert.equal((await f.read()).taskSpaces[state.key].phase, 'closed');
});

test('a Space still listed as agent-owned after the confirmation window reports pending, never user tabs', async t => {
  const f = await fixture(t);
  const {task, state} = await openTaskWorkspace(f.data());
  task.finish = async ({keep}) => {assert.deepEqual(keep, []); f.calls.push(['finish', state.id, keep]);};
  const result = await finishTaskWorkspace(task, state);
  assert.equal(result.state, 'cleanup_pending');
  assert.doesNotMatch(result.message, /你打开的页面|正由你操作/);
  assert.equal((await f.read()).taskSpaces[state.key].phase, 'cleanup_pending');
  assert.equal(f.calls.filter(call => call[0] === 'finish').length, 1, 'do not retry destructive control');
});

test('recovery corrects an old waiting_user result when the Space has already disappeared', async t => {
  const f = await fixture(t);
  const data = f.data(), {state} = await openTaskWorkspace(data);
  state.phase = 'waiting_user';
  state.reason = 'An earlier close result used stale metadata';
  await saveTaskWorkspace(f.filename, state);
  f.spaces.delete(state.id);
  f.calls.length = 0;
  assert.deepEqual(await cleanupTaskWorkspace(data), {state: 'closed'});
  assert.equal((await f.read()).taskSpaces[state.key].phase, 'closed');
  assert.equal((await f.read()).taskSpaces[state.key].reason, undefined);
  assert.deepEqual(f.calls, []);
});


test('a new task binds its source profile and rejects resuming a task moved to a different account', async t => {
  const f=await fixture(t);f.source.profileId='Default';
  const first=await openTaskWorkspace(f.data());
  assert.equal(first.state.profileId,'Default');
  assert.equal(f.spaces.get(first.state.id).profileId,'Default');
  assert.equal((await f.read()).taskSpaces[first.state.key].profileId,'Default');
  await finishTaskWorkspace(first.task,first.state,{mode:'handoff',reason:'待核对'});
  f.spaces.get(first.state.id).profileId='Profile 10';
  const prior=f.calls.length;
  await assert.rejects(openTaskWorkspace(f.data()),/归属已变化/);
  assert.equal(f.calls.slice(prior).some(c=>c[0]==='takeover'&&c[1]===first.state.id),false);
});


test('closed tasks keep their account binding when reopened from another profile', async t => {
  const f=await fixture(t);f.source.profileId='Default';
  const first=await openTaskWorkspace(f.data());
  await finishTaskWorkspace(first.task,first.state);
  f.source.profileId='Profile 10';
  const before=f.spaces.size;
  await assert.rejects(openTaskWorkspace(f.data()),/账号不一致/);
  assert.equal(f.spaces.size,before);
  assert.equal((await f.read()).taskSpaces[first.state.key].phase,'closed');
});
