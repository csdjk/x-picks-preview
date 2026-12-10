import assert from 'node:assert/strict';
import fs, {mkdtemp, readFile, writeFile, rm, mkdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {sourceMarker, openTaskWorkspace, saveTaskWorkspace, saveSourceWorkspace, finishTaskWorkspace, cleanupTaskWorkspace, hasTaskControl, hasPendingDrafts} from './task_space.mjs';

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
    source.pages[0].title = sourceMarker(source_nonce,'draft:edition/'+key,Date.now()+60000);
    source.pages[0].url = 'https://csdjk.github.io/x-picks-preview/?pick=' + key;
    return {workspace_file: filename, draft_key: '2026-12-10/' + key + '/edition', source_nonce};
  }
  return {dir, filename, spaces, source, other, calls, data, addSpace,
    read: async () => JSON.parse(await readFile(filename, 'utf8'))};
}

test('confirmed completion closes only its dedicated Space and retains local drafts and submission locks', async t => {
  const f = await fixture(t);
  const sourcePages = structuredClone(f.source.pages);
  const data = f.data(), {task, state} = await openTaskWorkspace(data);
  assert.notEqual(state.id, f.source.id);
  assert.notEqual(state.id, f.other.id);
  assert.equal(f.source.ownership, 'user');
  assert.deepEqual(f.source.pages[1], sourcePages[1]);
  assert.equal(f.calls.some(call => call[1] === f.source.id && ['claim','takeover','handoff','taskSpace'].includes(call[0])),false);
  assert.equal(await hasTaskControl(state), true);
  state.drafts[data.draft_key + '/x'] = {target: 'prepared-tab', ready: true, expected_text: 'Text\n\nLink',
    media_file: 'C:\\media\\video.mp4', submission_started: true, published: true};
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
  assert.equal(f.source.ownership,'user');
  assert.equal(f.calls.some(c=>c[1]===f.source.id),false);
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
  state.phase = 'cleanup_pending';
  await saveTaskWorkspace(f.filename, state);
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

test('task and source writes retry transient sharing violations using isolated same-directory files', async t => {
  const f = await fixture(t);
  const {state} = await openTaskWorkspace(f.data());
  const legacy = f.filename + '.tmp';
  await mkdir(legacy);
  const original = fs.rename, moved = [];
  const failures = ['EPERM','EBUSY','EACCES'];
  t.mock.method(fs, 'rename', async (from, to) => {
    assert.equal(to, f.filename);
    assert.equal(path.dirname(from), f.dir);
    assert.notEqual(from, legacy);
    moved.push(from);
    if (failures.length) throw Object.assign(new Error('scanner'), {code:failures.shift()});
    return original(from, to);
  });
  state.drafts.douyin = {submission_started:true};
  await saveTaskWorkspace(f.filename, state);
  assert.equal(moved.length, 4);
  assert.equal(new Set(moved).size, 1);
  failures.push('EPERM');
  await saveSourceWorkspace(f.filename, {record:state.record,id:f.source.id,profileId:'default',drafts:{x:{ready:true}}});
  const saved = await f.read();
  assert.equal(saved.taskSpaces[state.key].drafts.douyin.submission_started, true);
  assert.equal(saved.sourceSpaces[f.source.id].drafts.x.ready, true);
  assert.equal(moved.length, 6);
  assert.equal(new Set(moved).size, 2);
  assert.deepEqual((await fs.readdir(f.dir)).sort(), ['workspace.json','workspace.json.tmp']);
});

test('exhausted rename retries leave the original lock intact and clean only the owned temp', async t => {
  const f = await fixture(t), {state} = await openTaskWorkspace(f.data());
  state.drafts.channels = {submission_started:true};
  await saveTaskWorkspace(f.filename,state);
  const before = await readFile(f.filename);
  const collision = f.filename + '.other.tmp';
  await writeFile(collision,'unrelated');
  const failure = t.mock.method(fs, 'rename', async () => { throw Object.assign(new Error('busy'),{code:'EPERM'}); });
  state.drafts.channels.published = true;
  await assert.rejects(saveTaskWorkspace(f.filename,state), {code:'EPERM'});
  assert.equal(failure.mock.callCount(),6);
  assert.deepEqual(await readFile(f.filename), before);
  assert.equal(await readFile(collision,'utf8'), 'unrelated');
  assert.deepEqual((await fs.readdir(f.dir)).sort(), ['workspace.json','workspace.json.other.tmp']);
});

test('a delayed checkpoint cannot overwrite a submission lock saved during backoff', async t => {
  const f = await fixture(t), {state} = await openTaskWorkspace(f.data());
  const newer = await f.read();
  newer.taskSpaces[state.key].drafts.x = {submission_started:true,published:true};
  const rename = t.mock.method(fs, 'rename', async () => {
    await writeFile(f.filename, JSON.stringify(newer));
    throw Object.assign(new Error('delayed'),{code:'EBUSY'});
  });
  await assert.rejects(saveTaskWorkspace(f.filename,state), /记录已更新/);
  await assert.rejects(saveTaskWorkspace(f.filename,state), /记录已更新/);
  assert.equal(rename.mock.callCount(),1);
  assert.deepEqual(await f.read(), newer);
  assert.deepEqual(await fs.readdir(f.dir), ['workspace.json']);
});

test('overlapping checkpoints retain order and recover a transient temp open failure', async t => {
  const f = await fixture(t), {state} = await openTaskWorkspace(f.data());
  const original = fs.open, opened = [];
  t.mock.method(fs, 'open', async (filename, flags) => {
    assert.equal(flags,'wx');
    opened.push(filename);
    if (opened.length===1) throw Object.assign(new Error('busy'), {code:'EACCES'});
    return original(filename, flags);
  });
  state.drafts.x = {submission_started:true};
  const first = saveTaskWorkspace(f.filename,state);
  state.drafts.x.published = true;
  await Promise.all([first, saveTaskWorkspace(f.filename,state)]);
  assert.equal(new Set(opened).size,3);
  assert.deepEqual((await f.read()).taskSpaces[state.key].drafts.x, {submission_started:true,published:true});
  assert.deepEqual(await fs.readdir(f.dir), ['workspace.json']);
});

test('failure to persist results prevents destructive Space closure', async t => {
  const f = await fixture(t);
  const {task, state} = await openTaskWorkspace(f.data());
  const original = await readFile(f.filename);
  const failure = t.mock.method(fs, 'rename', async () => { throw Object.assign(new Error('full'), {code:'ENOSPC'}); });
  assert.equal((await finishTaskWorkspace(task, state)).state, 'cleanup_pending');
  assert.equal(failure.mock.callCount(),2, 'no retries on permanent errors, only normal cleanup fallback');
  assert.deepEqual(await readFile(f.filename), original);
  assert.deepEqual(await fs.readdir(f.dir), ['workspace.json']);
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
  sourceNow.pages.push({title: sourceMarker(data.source_nonce,'draft:edition/pick',Date.now()+60000),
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



test('pending drafts distinguish real editor progress from empty reservations across platforms', () => {
  const empty = {target: 'reserved-tab', token: 'ownership-token', ready: false};
  assert.equal(hasPendingDrafts({empty}), false);
  assert.equal(hasPendingDrafts({empty: {...empty, channels: {request_hash: 'request', expected_title: 'planned title',
    last: {title: '', text: '', mediaSignature: '[[],[],0]', tags: []}}}}), false);
  const pending = [
    {ready: true}, {submission_started: true}, {text_written: true, expected_text: 'Prepared X post'},
    {xhs: {upload_started: true}}, {douyin: {media_ready: true}},
    {kuaishou: {operation_pending: 'cover'}}, {bilibili: {pending_operation: {key: 'body'}}},
    {bilibili: {cover_operation: {stage: 'saving'}}}, {channels: {cover_in_progress: {stage: 'saving'}}},
    {channels: {last: {title: 'Title', text: ''}}}, {xhs: {tags_done: 1}},
    {kuaishou: {media_signature: '[["video.mp4"],"",1]'}},
    {resumeDraft: {ready: true}}
  ];
  for (const draft of pending) {
    assert.equal(hasPendingDrafts({published: {published: true}, pending: draft}), true, JSON.stringify(draft));
    assert.equal(hasPendingDrafts({done: {...draft, published: true}}), false, 'a confirmed receipt finishes this draft');
  }
});

test('completion preserves a prepared page and its target until a later confirmed publication', async t => {
  const f = await fixture(t), data = f.data();
  const {task, state} = await openTaskWorkspace(data);
  state.drafts.channels = {target: 'original-editor', ready: true, channels: {upload_started: true}};
  f.spaces.get(state.id).pages[0].targetId = 'original-editor';
  state.drafts.x = {published: true, submission_started: true};
  const before = structuredClone(state.drafts);
  assert.equal((await finishTaskWorkspace(task, state)).state, 'waiting_user');
  assert.equal(f.calls.some(call => call[0] === 'finish'), false);
  assert.deepEqual((await f.read()).taskSpaces[state.key].drafts, before);
  assert.equal(f.spaces.get(state.id).ownership, 'agentDelegatedToUser');
  const resumed = await openTaskWorkspace(f.data());
  assert.equal(resumed.state.id, state.id);
  assert.equal(resumed.state.drafts.channels.target, 'original-editor');
  resumed.state.drafts.channels.submission_started = true;
  resumed.state.drafts.channels.published = true;
  assert.equal((await finishTaskWorkspace(resumed.task, resumed.state)).state, 'closed');
});

test('recovery hands off unfinished upload, editor operation, and unknown submission without closing', async t => {
  for (const [name, draft] of [
    ['upload', {xhs: {upload_started: true}}],
    ['editor operation', {bilibili: {pending_operation: {key: 'body'}}}],
    ['unknown submission', {ready: true, submission_started: true}]
  ]) await t.test(name, async sub => {
    const f = await fixture(sub), data = f.data(), {state} = await openTaskWorkspace(data);
    state.phase = 'cleanup_pending';
    state.drafts.pending = {target: 'original-tab', ...draft};
    f.spaces.get(state.id).pages[0].targetId = 'original-tab';
    await saveTaskWorkspace(f.filename, state);
    f.calls.length = 0;
    assert.equal((await cleanupTaskWorkspace(data)).state, 'waiting_user');
    assert.deepEqual(f.calls.filter(call => call[0] === 'finish'), []);
    assert.deepEqual(f.calls.filter(call => call[0] === 'handoff'), [['handoff', state.id]]);
    const saved = (await f.read()).taskSpaces[state.key];
    assert.equal(saved.phase, 'waiting_user');
    assert.deepEqual(saved.drafts, state.drafts);
  });
});

test('stale cleanup never interrupts running or waiting-user work even when the browser is agent-owned', async t => {
  const f = await fixture(t), data = f.data(), {state} = await openTaskWorkspace(data);
  state.drafts.channels = {ready: true, submission_started: true};
  for (const phase of ['running', 'waiting_user']) {
    state.phase = phase;
    await saveTaskWorkspace(f.filename, state);
    const before = await readFile(f.filename, 'utf8');
    f.calls.length = 0;
    const result = await cleanupTaskWorkspace(data);
    assert.equal(result.state, phase === 'running' ? 'cleanup_pending' : 'waiting_user');
    assert.deepEqual(f.calls, [], 'do not close, hand off, claim, or resume an active browser');
    assert.equal(await readFile(f.filename, 'utf8'), before, 'do not overwrite the active worker checkpoints');
  }
});

test('cleanup rechecks a task resumed while its browser handle was being obtained', async t => {
  const f = await fixture(t), data = f.data(), {state} = await openTaskWorkspace(data);
  state.phase = 'cleanup_pending';
  state.drafts.x = {published: true};
  await saveTaskWorkspace(f.filename, state);
  const getTask = globalThis.taskSpace;
  globalThis.taskSpace = async (...args) => {
    const task = await getTask(...args);
    const record = await f.read(), item = record.taskSpaces[state.key];
    item.phase = 'running';
    item.drafts.channels = {target: 'new-submission', ready: true, submission_started: true};
    item.updated_at += 1;
    await writeFile(f.filename, JSON.stringify(record));
    return task;
  };
  f.calls.length = 0;
  assert.equal((await cleanupTaskWorkspace(data)).state, 'cleanup_pending');
  assert.equal(f.calls.some(call => ['finish', 'handoff', 'claim', 'takeover'].includes(call[0])), false);
  const current = (await f.read()).taskSpaces[state.key];
  assert.equal(current.phase, 'running');
  assert.equal(current.drafts.channels.submission_started, true);
});


test('recovery rechecks after browser reads and never overwrites a newly running submission', async t => {
  for (const boundary of ['task tabs', 'Space listing']) await t.test(boundary, async sub => {
    const f = await fixture(sub), data = f.data(), {task, state} = await openTaskWorkspace(data);
    state.phase = 'cleanup_pending';
    state.drafts.channels = {target: 'live-editor', ready: true};
    f.spaces.get(state.id).pages[0].targetId = 'live-editor';
    await saveTaskWorkspace(f.filename, state);
    let savedByNewRun, reads = 0;
    const resume = async () => {
      const record = await f.read(), item = record.taskSpaces[state.key];
      item.phase = 'running';
      item.updated_at += 1;
      item.drafts.channels.submission_started = true;
      savedByNewRun = JSON.stringify(record);
      await writeFile(f.filename, savedByNewRun);
    };
    if (boundary === 'task tabs') {
      const tabs = task.tabs.bind(task);
      task.tabs = async () => {reads++; await resume(); return tabs();};
    } else {
      const list = globalThis.listTaskSpaces;
      globalThis.listTaskSpaces = async () => {
        const entries = await list();
        if (++reads === 2) await resume(); // cleanup's initial read, then finish's read
        return entries;
      };
    }
    f.calls.length = 0;
    assert.equal((await cleanupTaskWorkspace(data)).state, 'cleanup_pending');
    assert.ok(savedByNewRun, 'the newer submit ran inside the browser-read window');
    assert.equal(await readFile(f.filename, 'utf8'), savedByNewRun, 'new locks and running phase remain untouched');
    assert.equal(f.calls.some(call => ['finish', 'handoff', 'claim', 'takeover'].includes(call[0])), false);
    assert.equal(f.calls.filter(call => call[0] === 'taskSpace').length, 1, 'no blind recovery retry');
    assert.equal(reads, boundary === 'task tabs' ? 1 : 2, 'no second cleanup after detecting newer work');
    assert.equal(f.spaces.has(state.id), true);
  });
});

test('recovery closes confirmed publications while preserving their durable submission locks', async t => {
  const f = await fixture(t), data = f.data(), {state} = await openTaskWorkspace(data);
  state.phase = 'cleanup_pending';
  state.drafts.channels = {ready: true, submission_started: true, published: true,
    channels: {upload_started: true, body_done: true}};
  await saveTaskWorkspace(f.filename, state);
  assert.equal((await cleanupTaskWorkspace(data)).state, 'closed');
  assert.equal((await f.read()).taskSpaces[state.key].drafts.channels.submission_started, true);
});


test('obsolete revision drafts without a live target do not retain a completed task Space', async t => {
  const f = await fixture(t), data = f.data(), {task, state} = await openTaskWorkspace(data);
  f.spaces.get(state.id).pages[0].targetId = 'current-tab';
  state.drafts.old = {target: 'closed-old-revision', ready: true, channels: {upload_started: true}};
  state.drafts.current = {target: 'current-tab', ready: true, submission_started: true, published: true};
  state.drafts.migrated = {submission_started: true};
  assert.equal((await finishTaskWorkspace(task, state)).state, 'closed');
  assert.deepEqual((await f.read()).taskSpaces[state.key].drafts, state.drafts, 'historical locks remain durable');
});

test('failing to enumerate pending editor tabs preserves the Space for review', async t => {
  const f = await fixture(t), data = f.data(), {task, state} = await openTaskWorkspace(data);
  state.drafts.pending = {target: 'possibly-live-tab', ready: true};
  task.tabs = async () => {throw new Error('browser inspection interrupted');};
  assert.equal((await finishTaskWorkspace(task, state)).state, 'waiting_user');
  assert.equal(f.calls.some(call => call[0] === 'finish'), false);
  assert.equal(f.spaces.has(state.id), true);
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
