import assert from 'node:assert/strict';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {runPublish, runCleanup} from './publish_browser.mjs';

const entries = {
  x: 'https://x.com/compose/post',
  xhs: 'https://creator.xiaohongshu.com/publish/publish?source=official',
};
const publicUrls = {
  x: 'https://x.com/example/status/1234567890123456789',
  xhs: 'https://www.xiaohongshu.com/explore/1234567890abcdef12345678',
};

async function harness(t, options = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), 'xpicks-runner-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const events = [], calls = [], pages = [], navigations = [], activations = [], completions = [];
  let serial = 0, workspaceCalls = 0, completed = 0, handedOff = 0, controlCalls = 0, newPageCalls = 0;
  const data = {
    action: 'publish', confirm_publish: true,
    workspace_file: path.join(dir, 'workspace.json'), cancel_file: path.join(dir, 'cancel.json'),
    source_nonce: '0123456789abcdef'.repeat(2), draft_key: '2026-12-09/example/edition/job',
    platforms: ['x', 'xhs'], actions: {x: 'publish', xhs: 'publish'}, revisions: {x: 1, xhs: 1},
    copy: {
      x: {text: 'A useful new project!', media_file: path.join(dir, 'same.mp4'), mime: 'video/mp4'},
      xhs: {title: '一个新发现！', text: '这个效果可以直接试！', tags: ['开源'], media_file: path.join(dir, 'same.mp4'), mime: 'video/mp4'},
    },
  };
  const sourceRecords = {
    493: {profileId: 'current-profile', drafts: {userDraft: {target: 'source-user-draft', ready: true}}},
    600: {profileId: 'another-profile', drafts: {untouched: {target: 'another-target', ready: true}}},
  };
  const taskKey = 'current-task';
  const record = {legacy: 'keep', sourceSpaces: structuredClone(sourceRecords), taskSpaces: {}};
  const state = {kind: 'task', id: 701, sourceId: 493, phase: 'running', record, drafts: {}};
  function page({href = 'about:blank', target, managed = true, body = '', openedBy = 'agent'} = {}) {
    const label = 'p' + ++serial;
    const item = {
      label, targetId: target || 'target-' + serial, href, managed, body, openedBy, closed: false,
      async url() { return this.href; },
      async goto(url) { this.href = url; navigations.push({target: this.targetId, url}); },
      async cdp(method) { assert.equal(method, 'Page.bringToFront'); activations.push(this.targetId); },
    };
    pages.push(item); return item;
  }
  const task = {
    spaceId: 701,
    async tabs() { return pages.filter(p => !p.closed).map(p => ({page: p, label: p.managed ? p.label : undefined, targetId: p.targetId, url: p.href, openedBy: p.openedBy})); },
    async pages() { return pages.filter(p => p.managed && !p.closed); },
    async newPage() { newPageCalls++; return page(); },
    async adopt(item) { item.managed = true; return item; },
    page(label) { const item = pages.find(p => p.label === label && !p.closed); assert.ok(item); return item; },
    async finish({keep}) {
      assert.deepEqual(keep, [], 'automatic completion must close owned task tabs');
      for (const p of pages.filter(p => p.managed)) { p.managed = false; p.closed = true; }
    },
    async handOff() { handedOff++; },
  };
  const save = async (filename, selected) => {
    assert.equal(filename, data.workspace_file);
    assert.equal(selected, state);
    record.taskSpaces[taskKey] = {id: state.id, sourceId: state.sourceId, phase: state.phase, drafts: structuredClone(state.drafts)};
    await writeFile(filename, JSON.stringify(record));
  };
  const adapters = Object.fromEntries(['x', 'xhs'].map(platform => [platform, {
    async prepare(part, ctx) {
      calls.push({platform, method: 'prepare', confirm_publish: part.confirm_publish, target: ctx.draft.target});
      if (options.prepare) {
        const result = await options.prepare(platform, part, ctx, {data, events, calls});
        if (result) return result;
      }
      if ((await ctx.page.url()) === 'about:blank') await ctx.page.goto(entries[platform]);
      ctx.draft.ready = true;
      await ctx.saveDraft();
      return {state: 'ready'};
    },
    async publish(part, ctx) {
      calls.push({platform, method: 'publish', confirm_publish: part.confirm_publish, target: ctx.draft.target});
      assert.equal(part.confirm_publish, true, 'a platform may publish only with its own explicit intent');
      ctx.draft.submission_started = true; await ctx.saveDraft();
      if (options.publish) {
        const result = await options.publish(platform, part, ctx, {data, events, calls});
        if (result) return result;
      }
      ctx.draft.published = true; ctx.draft.url = publicUrls[platform]; await ctx.saveDraft();
      return {state: 'published', url: publicUrls[platform]};
    },
  }]));
  const hooks = {
    workspace: async () => {
      workspaceCalls++;
      if (options.initialBlank) page();
      return {task, state};
    },
    adapters, save,
    control: async selected => {
      assert.equal(selected, state);
      controlCalls++;
      return options.control ? options.control(state, {data, calls, count: controlCalls}) : true;
    },
    complete: async (selected, selectedState, {mode, reason}) => {
      assert.equal(selected, task); assert.equal(selectedState, state);
      assert.ok(['close', 'handoff'].includes(mode));
      completed++; completions.push({mode, reason});
      if (options.completeError) throw new Error('Space service temporarily unavailable');
      if (mode === 'handoff') {
        assert.ok(reason);
        state.phase = 'waiting_user'; await save(data.workspace_file, state); await task.handOff();
        return {state: 'waiting_user', message: reason};
      }
      assert.equal(reason, undefined);
      state.phase = 'closing'; await save(data.workspace_file, state);
      await task.finish({keep: []});
      state.phase = 'closed'; await save(data.workspace_file, state);
      return {state: 'closed'};
    },
    emit: event => events.push(event),
  };
  await writeFile(data.workspace_file, JSON.stringify(record));
  const key = (platform, revision = data.revisions[platform]) => data.draft_key + '/' + platform + '/' + revision;
  const stored = async () => JSON.parse(await readFile(data.workspace_file, 'utf8'));
  const storedDrafts = async () => (await stored()).taskSpaces[taskKey].drafts;
  return {data, state, task, hooks, calls, pages, events, navigations, activations, completions,
    page, key, stored, storedDrafts, sourceRecords,
    get workspaceCalls() { return workspaceCalls; }, get completed() { return completed; },
    get handedOff() { return handedOff; }, get newPageCalls() { return newPageCalls; }};
}

function assertClosed(h, result) {
  assert.equal(result.workspace.state, 'closed');
  assert.deepEqual(h.completions.map(x => x.mode), ['close']);
  assert.equal(h.handedOff, 0);
  assert.ok(h.pages.every(p => p.closed));
  assert.equal(h.activations.length, 0, 'automatic tasks must not steal focus');
}

function assertWaiting(h, result) {
  assert.equal(result.workspace.state, 'waiting_user');
  assert.deepEqual(h.completions.map(x => x.mode), ['handoff']);
  assert.equal(h.handedOff, 1);
  assert.ok(h.pages.every(p => !p.closed), 'manual work must remain available');
}

test('mixed platform actions carry only their own publication authorization and close after saving', async t => {
  const h = await harness(t);
  h.data.actions = {x: 'prepare', xhs: 'publish'};
  h.data.revisions = {x: 2, xhs: 3};
  const original = {target: 'old-user-draft', token: 'old', ready: true};
  h.state.drafts[h.key('x', 1)] = structuredClone(original);
  const result = await runPublish(h.data, h.hooks);
  assert.deepEqual(h.calls.map(({platform, method, confirm_publish}) => [platform, method, confirm_publish]), [
    ['x', 'prepare', false], ['xhs', 'prepare', true], ['xhs', 'publish', true],
  ]);
  assert.equal(result.platforms.x.state, 'ready');
  assert.equal(result.platforms.xhs.state, 'published');
  assert.deepEqual((await h.stored()).sourceSpaces, h.sourceRecords);
  const drafts = await h.storedDrafts();
  assert.deepEqual(drafts[h.key('x', 1)], original);
  assert.equal(drafts[h.key('x', 2)].ready, true);
  assert.equal(drafts[h.key('xhs', 3)].published, true);
  assertClosed(h, result);
});

test('prepare-only tasks preserve restorable drafts and close without submitting', async t => {
  const h = await harness(t);
  h.data.action = 'prepare'; h.data.confirm_publish = false;
  h.data.actions = {x: 'prepare', xhs: 'prepare'};
  const result = await runPublish(h.data, h.hooks);
  assert.deepEqual(Object.values(result.platforms).map(x => x.state), ['ready', 'ready']);
  assert.deepEqual(h.calls.map(x => [x.method, x.confirm_publish]), [['prepare', false], ['prepare', false]]);
  const drafts = await h.storedDrafts();
  for (const platform of h.data.platforms) {
    assert.equal(drafts[h.key(platform)].ready, true);
    assert.equal(drafts[h.key(platform)].submission_started, undefined);
  }
  assertClosed(h, result);
});

test('a cancellation before starting does not create a Space or touch a platform', async t => {
  const h = await harness(t, {initialBlank: true});
  await writeFile(h.data.cancel_file, JSON.stringify({cancel: true}));
  const result = await runPublish(h.data, h.hooks);
  assert.deepEqual(Object.values(result.platforms).map(x => x.state), ['cancelled', 'cancelled']);
  assert.equal(h.workspaceCalls, 0);
  assert.equal(h.completed, 0);
  assert.deepEqual(h.calls, []);
  assert.equal(h.pages.length, 0);
  assert.deepEqual((await h.stored()).sourceSpaces, h.sourceRecords);
});

test('cancellation during preparation prevents that submit and the next platform then closes', async t => {
  const h = await harness(t, {prepare: async (platform, part, ctx, {data}) => {
    assert.equal(platform, 'x');
    ctx.draft.ready = true; await ctx.saveDraft();
    await writeFile(data.cancel_file, JSON.stringify({cancel: true}));
    return {state: 'ready'};
  }});
  const result = await runPublish(h.data, h.hooks);
  assert.deepEqual(h.calls.map(x => x.method), ['prepare']);
  assert.equal(result.platforms.x.state, 'cancelled');
  assert.equal(result.platforms.xhs.state, 'cancelled');
  assert.equal(h.pages.length, 1);
  const drafts = await h.storedDrafts();
  assert.equal(drafts[h.key('x')].ready, true);
  assert.equal(drafts[h.key('x')].submission_started, undefined);
  assertClosed(h, result);
});

test('the agent-created initial blank p1 is reused for the first platform', async t => {
  const h = await harness(t, {initialBlank: true});
  h.data.action = 'prepare'; h.data.confirm_publish = false;
  h.data.actions = {x: 'prepare', xhs: 'prepare'};
  const result = await runPublish(h.data, h.hooks);
  assert.equal(h.pages.length, 2, 'two platforms must not leave a third empty p1 behind');
  assert.equal(h.newPageCalls, 1);
  assert.equal(h.pages[0].label, 'p1');
  assert.equal(h.calls[0].target, h.pages[0].targetId);
  assert.deepEqual(h.pages.map(p => p.href), [entries.x, entries.xhs]);
  assertClosed(h, result);
});

test('a user-created blank tab is not selected as the initial platform composer', async t => {
  const h = await harness(t);
  const userBlank = h.page({managed: false, openedBy: 'user'});
  h.data.platforms = ['x']; h.data.actions = {x: 'prepare'};
  h.data.action = 'prepare'; h.data.confirm_publish = false;
  const result = await runPublish(h.data, h.hooks);
  assert.notEqual(h.calls[0].target, userBlank.targetId);
  assert.equal(result.platforms.x.state, 'ready');
  assert.equal(userBlank.href, 'about:blank');
  assert.equal(userBlank.closed, false);
  assert.deepEqual(h.completions.map(x => x.mode), ['close']);
  assert.equal(h.pages[1].closed, true);
});

test('opening a closed unsubmitted draft restores it and hands it off without publishing', async t => {
  const h = await harness(t);
  h.data.action = 'open'; h.data.confirm_publish = false;
  h.data.platforms = ['xhs']; h.data.actions = {xhs: 'open'};
  h.state.drafts[h.key('xhs')] = {target: 'closed-target', token: 'old', ready: true};
  const result = await runPublish(h.data, h.hooks);
  assert.deepEqual(h.calls.map(({platform, method, confirm_publish}) => [platform, method, confirm_publish]), [['xhs', 'prepare', false]]);
  assert.equal(result.platforms.xhs.state, 'ready');
  assert.equal(h.pages.length, 1);
  assert.equal(h.activations.length, 1);
  assert.equal(h.pages[0].href, entries.xhs);
  const restored = (await h.storedDrafts())[h.key('xhs')];
  assert.equal(restored.target, h.pages[0].targetId);
  assert.equal(restored.ready, true);
  assert.equal(restored.submission_started, undefined);
  assertWaiting(h, result);
});

test('opening an existing edited draft only activates its tab and preserves it for the user', async t => {
  const h = await harness(t);
  h.data.action = 'open'; h.data.confirm_publish = false;
  h.data.platforms = ['x']; h.data.actions = {x: 'open'};
  const p = h.page({href: entries.x, managed: false, body: 'The writer changed everything'});
  const draft = {target: p.targetId, token: 'existing', ready: true};
  h.state.drafts[h.key('x')] = draft;
  const result = await runPublish(h.data, h.hooks);
  assert.deepEqual(h.calls, []);
  assert.deepEqual(h.navigations, []);
  assert.deepEqual(h.activations, [p.targetId]);
  assert.equal(h.pages.length, 1);
  assert.equal(p.body, 'The writer changed everything');
  assert.equal(h.state.drafts[h.key('x')], draft);
  assertWaiting(h, result);
});

test('opening a closed published draft hands off its receipt and never prepares or resubmits', async t => {
  const h = await harness(t);
  h.data.action = 'open'; h.data.confirm_publish = false;
  h.data.platforms = ['xhs']; h.data.actions = {xhs: 'open'};
  h.state.drafts[h.key('xhs')] = {target: 'closed-target', token: 'old', ready: false,
    submission_started: true, published: true, url: publicUrls.xhs};
  const result = await runPublish(h.data, h.hooks);
  assert.deepEqual(h.calls, []);
  assert.equal(h.pages[0].href, publicUrls.xhs);
  assert.equal(h.activations.length, 1);
  const saved = (await h.storedDrafts())[h.key('xhs')];
  assert.equal(saved.submission_started, true);
  assert.equal(saved.published, true);
  assertWaiting(h, result);
});

test('opening a closed uncertain draft uses a review entry and hands off instead of composing again', async t => {
  const h = await harness(t);
  h.data.action = 'open'; h.data.confirm_publish = false;
  h.data.platforms = ['xhs']; h.data.actions = {xhs: 'open'};
  h.state.drafts[h.key('xhs')] = {target: 'closed-target', token: 'old', submission_started: true};
  const result = await runPublish(h.data, h.hooks);
  assert.deepEqual(h.calls, []);
  assert.ok(h.pages[0].href.startsWith('https://creator.xiaohongshu.com/'));
  assert.ok(!h.pages[0].href.includes('/publish/publish'));
  assert.equal((await h.storedDrafts())[h.key('xhs')].submission_started, true);
  assertWaiting(h, result);
});

test('closed submitted drafts stay locked on a repeated publish request and uncertain results wait for review', async t => {
  const h = await harness(t);
  h.state.drafts[h.key('x')] = {target: 'closed-x', token: 'x', submission_started: true, published: true, url: publicUrls.x};
  h.state.drafts[h.key('xhs')] = {target: 'closed-xhs', token: 'xhs', submission_started: true};
  const result = await runPublish(h.data, h.hooks);
  assert.equal(result.platforms.x.state, 'published');
  assert.equal(result.platforms.xhs.state, 'uncertain');
  assert.equal(h.pages.length, 0);
  assert.deepEqual(h.calls, []);
  assert.equal((await h.storedDrafts())[h.key('xhs')].submission_started, true);
  assertWaiting(h, result);
});

test('a generic uncertain publication preserves its submission lock and pauses the other platform', async t => {
  const h = await harness(t, {publish: async () => ({state: 'uncertain', message: '暂时无法确认发布结果。'})});
  const result = await runPublish(h.data, h.hooks);
  assert.equal(result.platforms.x.state, 'uncertain');
  assert.equal(result.platforms.x.message, '暂时无法确认发布结果。');
  assert.equal(result.platforms.xhs.state, 'user_editing');
  assert.deepEqual(h.calls.map(x => [x.platform, x.method]), [['x', 'prepare'], ['x', 'publish']]);
  const drafts = await h.storedDrafts();
  assert.equal(drafts[h.key('x')].submission_started, true);
  assert.equal(drafts[h.key('x')].published, undefined);
  assert.equal(drafts[h.key('xhs')], undefined);
  assert.equal(h.pages.length, 1);
  assertWaiting(h, result);
});

test('a saved uncertain submission blocks later platforms without preparing or resubmitting', async t => {
  const h = await harness(t);
  h.state.drafts[h.key('x')] = {target: 'closed-x', token: 'x', submission_started: true};
  const result = await runPublish(h.data, h.hooks);
  assert.equal(result.platforms.x.state, 'uncertain');
  assert.equal(result.platforms.xhs.state, 'user_editing');
  assert.deepEqual(h.calls, []);
  assert.equal(h.pages.length, 0);
  assert.equal((await h.storedDrafts())[h.key('x')].submission_started, true);
  assertWaiting(h, result);
});

test('an exception after submission becomes uncertain and pauses the later platform for review', async t => {
  const h = await harness(t, {publish: async () => { throw new Error('Connection interrupted'); }});
  const result = await runPublish(h.data, h.hooks);
  assert.equal(result.platforms.x.state, 'uncertain');
  assert.equal(result.platforms.xhs.state, 'user_editing');
  assert.deepEqual(h.calls.map(x => [x.platform, x.method]), [['x', 'prepare'], ['x', 'publish']]);
  assert.equal((await h.storedDrafts())[h.key('x')].submission_started, true);
  assertWaiting(h, result);
});

test('one platform failure leaves the other platform independent and closes with its receipt saved', async t => {
  const h = await harness(t, {prepare: async platform => { if (platform === 'x') throw new Error('X is unavailable'); }});
  const result = await runPublish(h.data, h.hooks);
  assert.equal(result.platforms.x.state, 'error');
  assert.equal(result.platforms.xhs.state, 'published');
  assert.equal(h.calls.filter(x => x.method === 'publish').length, 1);
  assert.equal((await h.storedDrafts())[h.key('xhs')].published, true);
  assertClosed(h, result);
});

test('a later platform failure keeps the already-published receipt and still closes', async t => {
  const h = await harness(t, {prepare: async platform => { if (platform === 'xhs') throw new Error('Media service unavailable'); }});
  const result = await runPublish(h.data, h.hooks);
  assert.equal(result.platforms.x.state, 'published');
  assert.equal(result.platforms.x.url, publicUrls.x);
  assert.equal(result.platforms.xhs.state, 'error');
  assert.deepEqual(h.calls.filter(x => x.method === 'publish').map(x => x.platform), ['x']);
  const saved = (await h.storedDrafts())[h.key('x')];
  assert.equal(saved.published, true);
  assert.equal(saved.url, publicUrls.x);
  assertClosed(h, result);
});

for (const pending of [
  {label: 'login', state: 'login', message: '请登录后继续。'},
  {label: 'user editing', state: 'user_editing', message: '正在等待你完成编辑。'},
  {label: 'verification challenge', state: 'error', message: '请完成验证码后继续。'},
]) {
  test(pending.label + ' pauses all remaining platforms even while task control is unchanged', async t => {
    const h = await harness(t, {
      control: () => true,
      prepare: async () => ({state: pending.state, message: pending.message}),
    });
    const result = await runPublish(h.data, h.hooks);
    assert.equal(result.platforms.x.state, pending.state);
    assert.equal(result.platforms.x.message, pending.message);
    assert.equal(result.platforms.xhs.state, 'user_editing');
    assert.deepEqual(h.calls.map(x => [x.platform, x.method]), [['x', 'prepare']]);
    assert.equal(h.pages.length, 1, 'the later platform must not even open a composer');
    assert.equal(h.activations.length, 0);
    assert.equal((await h.storedDrafts())[h.key('xhs')], undefined);
    assertWaiting(h, result);
  });
}

test('a thrown verification error pauses the later platform and preserves the challenge', async t => {
  const h = await harness(t, {prepare: async () => { throw new Error('请完成验证码后继续。'); }});
  const result = await runPublish(h.data, h.hooks);
  assert.equal(result.platforms.x.state, 'error');
  assert.equal(result.platforms.x.message, '请完成验证码后继续。');
  assert.equal(result.platforms.xhs.state, 'user_editing');
  assert.deepEqual(h.calls.map(x => [x.platform, x.method]), [['x', 'prepare']]);
  assert.equal(h.pages.length, 1);
  assertWaiting(h, result);
});

test('restoring drafts pauses at a login requirement before touching the next platform', async t => {
  const h = await harness(t, {prepare: async () => ({state: 'login', message: '请登录后继续。'})});
  h.data.action = 'open'; h.data.confirm_publish = false;
  h.data.actions = {x: 'open', xhs: 'open'};
  const result = await runPublish(h.data, h.hooks);
  assert.equal(result.platforms.x.state, 'login');
  assert.equal(result.platforms.xhs.state, 'user_editing');
  assert.deepEqual(h.calls.map(x => [x.platform, x.method, x.confirm_publish]), [['x', 'prepare', false]]);
  assert.equal(h.pages.length, 1);
  assert.equal((await h.storedDrafts())[h.key('xhs')], undefined);
  assertWaiting(h, result);
});

test('user takeover before preparation prevents all platform work and hands off', async t => {
  const h = await harness(t, {control: () => false});
  const result = await runPublish(h.data, h.hooks);
  assert.deepEqual(Object.values(result.platforms).map(x => x.state), ['user_editing', 'user_editing']);
  assert.deepEqual(h.calls, []);
  assert.equal(h.pages.length, 0);
  assert.equal(h.activations.length, 0);
  assertWaiting(h, result);
});

test('user takeover immediately after preparation stops submission and the remaining platform', async t => {
  let takenOver = false;
  const h = await harness(t, {
    control: () => !takenOver,
    prepare: async (platform, part, ctx) => {
      assert.equal(platform, 'x');
      ctx.draft.ready = true; await ctx.saveDraft();
      takenOver = true;
      return {state: 'ready'};
    },
  });
  const result = await runPublish(h.data, h.hooks);
  assert.deepEqual(Object.values(result.platforms).map(x => x.state), ['user_editing', 'user_editing']);
  assert.deepEqual(h.calls.map(x => [x.platform, x.method]), [['x', 'prepare']]);
  const drafts = await h.storedDrafts();
  assert.equal(drafts[h.key('x')].ready, true);
  assert.equal(drafts[h.key('x')].submission_started, undefined);
  assert.equal(drafts[h.key('xhs')], undefined);
  assertWaiting(h, result);
});

test('user takeover after one publication keeps its receipt and stops the remaining platform', async t => {
  const h = await harness(t, {control: (state, {calls}) => !calls.some(x => x.method === 'publish')});
  const result = await runPublish(h.data, h.hooks);
  assert.equal(result.platforms.x.state, 'published');
  assert.equal(result.platforms.xhs.state, 'user_editing');
  assert.deepEqual(h.calls.map(x => [x.platform, x.method]), [['x', 'prepare'], ['x', 'publish']]);
  assert.equal((await h.storedDrafts())[h.key('x')].url, publicUrls.x);
  assertWaiting(h, result);
});

test('a completion failure reports cleanup_pending without erasing publication receipts', async t => {
  const h = await harness(t, {completeError: true});
  const result = await runPublish(h.data, h.hooks);
  assert.equal(result.workspace.state, 'cleanup_pending');
  assert.deepEqual(Object.values(result.platforms).map(x => x.state), ['published', 'published']);
  assert.deepEqual(h.completions.map(x => x.mode), ['close']);
  const drafts = await h.storedDrafts();
  for (const platform of h.data.platforms) {
    assert.equal(drafts[h.key(platform)].published, true);
    assert.equal(drafts[h.key(platform)].url, publicUrls[platform]);
  }
  assert.deepEqual(h.events.at(-1), {workspace: result.workspace});
  assert.deepEqual((await h.stored()).sourceSpaces, h.sourceRecords);
});

test('a platform publish action without explicit confirmation is rejected before workspace access', async t => {
  const h = await harness(t);
  h.data.confirm_publish = false;
  await assert.rejects(runPublish(h.data, h.hooks), /发布请求不完整/);
  assert.equal(h.workspaceCalls, 0);
  assert.deepEqual(h.calls, []);
});

test('cleanup is an isolated nonpublishing action even when a request contains publication payloads', async t => {
  const h = await harness(t);
  h.data.action = 'cleanup'; h.data.confirm_publish = false;
  const seen = [];
  const result = await runCleanup(h.data, {
    ...h.hooks,
    cleanup: async data => { seen.push(data); return {state: 'closed'}; },
  });
  assert.deepEqual(seen, [h.data]);
  assert.deepEqual(result, {platforms: {}, workspace: {state: 'closed'}});
  assert.equal(h.workspaceCalls, 0);
  assert.equal(h.completed, 0);
  assert.deepEqual(h.calls, []);
  assert.equal(h.pages.length, 0);
});

test('cleanup rejects incomplete or publication-authorized requests before invoking the cleaner', async t => {
  const h = await harness(t);
  const base = {...h.data, action: 'cleanup', confirm_publish: false};
  const invalid = [
    null,
    {...base, action: 'publish'},
    {...base, action: 'prepare'},
    {...base, action: 'open'},
    {...base, confirm_publish: true},
    {...base, confirm_publish: undefined},
    {...base, workspace_file: 'relative-workspace.json'},
    {...base, draft_key: ''},
  ];
  let cleaned = 0;
  for (const data of invalid) {
    await assert.rejects(runCleanup(data, {cleanup: async () => { cleaned++; }}), /空间清理请求无效/);
  }
  assert.equal(cleaned, 0);
  assert.equal(h.workspaceCalls, 0);
  assert.deepEqual(h.calls, []);
});
