import assert from 'node:assert/strict';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {runPublish, runCleanup} from './publish_browser.mjs';

const entries = {
  x: 'https://x.com/compose/post',
  xhs: 'https://creator.xiaohongshu.com/publish/publish?source=official',
  douyin: 'https://creator.douyin.com/creator-micro/content/upload',
  kuaishou: 'https://cp.kuaishou.com/article/publish/video',
  bilibili: 'https://member.bilibili.com/platform/upload/video/frame',
  channels: 'https://channels.weixin.qq.com/platform/post/create',
};
const publicUrls = {
  x: 'https://x.com/example/status/1234567890123456789',
  xhs: 'https://www.xiaohongshu.com/explore/1234567890abcdef12345678',
  douyin: 'https://creator.douyin.com/creator-micro/content/manage',
  kuaishou: 'https://cp.kuaishou.com/article/manage/video',
  bilibili: 'https://www.bilibili.com/video/BV1example',
  channels: 'https://channels.weixin.qq.com/platform/post/list',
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
  for (const platform of Object.keys(entries).slice(2)) {
    data.copy[platform] = {title: '新发现的作品效果', text: '这个效果可以直接试！', tags: ['开源'],
      media_file: path.join(dir, 'same.mp4'), mime: 'video/mp4', original: false,
      source_url: 'https://x.com/artist/status/1234567890123456789', source_author: '@artist'};
  }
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
  const adapters = Object.fromEntries(Object.keys(entries).map(platform => [platform, {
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

test('mixed platform actions publish only approved targets and retain prepared editors', async t => {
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
  assertWaiting(h, result);
  assert.equal(h.activations.length, 0);
});

test('prepare-only tasks retain original editors without submitting', async t => {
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
  assertWaiting(h, result);
  assert.equal(h.activations.length, 0);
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

test('cancellation during preparation prevents submission and retains the prepared editor', async t => {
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
  assertWaiting(h, result);
  assert.equal(h.activations.length, 0);
});

test('the agent-created initial blank p1 is reused and retained for the first prepared platform', async t => {
  const h = await harness(t, {initialBlank: true});
  h.data.action = 'prepare'; h.data.confirm_publish = false;
  h.data.actions = {x: 'prepare', xhs: 'prepare'};
  const result = await runPublish(h.data, h.hooks);
  assert.equal(h.pages.length, 2, 'two platforms must not leave a third empty p1 behind');
  assert.equal(h.newPageCalls, 1);
  assert.equal(h.pages[0].label, 'p1');
  assert.equal(h.calls[0].target, h.pages[0].targetId);
  assert.deepEqual(h.pages.map(p => p.href), [entries.x, entries.xhs]);
  assertWaiting(h, result);
  assert.equal(h.activations.length, 0);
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
  assertWaiting(h, result);
  assert.equal(h.pages[1].closed, false);
  assert.equal(h.activations.length, 0);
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

test('an uncertain publication preserves only its own lock while the next approved platform completes', async t => {
  const h = await harness(t, {publish: async platform => platform === 'x' ? {state: 'uncertain', message: '暂时无法确认发布结果。'} : undefined});
  const result = await runPublish(h.data, h.hooks);
  assert.equal(result.platforms.x.state, 'uncertain');
  assert.equal(result.platforms.x.message, '暂时无法确认发布结果。');
  assert.equal(result.platforms.xhs.state, 'published');
  assert.deepEqual(h.calls.map(x => [x.platform, x.method]), [['x', 'prepare'], ['x', 'publish'], ['xhs', 'prepare'], ['xhs', 'publish']]);
  const drafts = await h.storedDrafts();
  assert.equal(drafts[h.key('x')].submission_started, true);
  assert.equal(drafts[h.key('x')].published, undefined);
  assert.equal(drafts[h.key('xhs')].published, true);
  assert.equal(h.pages.length, 2);
  assert.match(h.completions[0].reason, /X：暂时无法确认发布结果/);
  assertWaiting(h, result);
});

test('a saved uncertain submission is never prepared or resent while other platforms continue', async t => {
  const h = await harness(t);
  h.state.drafts[h.key('x')] = {target: 'closed-x', token: 'x', submission_started: true};
  const result = await runPublish(h.data, h.hooks);
  assert.equal(result.platforms.x.state, 'uncertain');
  assert.equal(result.platforms.xhs.state, 'published');
  assert.deepEqual(h.calls.map(x => [x.platform, x.method]), [['xhs', 'prepare'], ['xhs', 'publish']]);
  assert.equal(h.pages.length, 1);
  assert.equal((await h.storedDrafts())[h.key('x')].submission_started, true);
  assertWaiting(h, result);
});

test('an exception after submission keeps its lock and lets the independent platform finish', async t => {
  const h = await harness(t, {publish: async platform => { if (platform === 'x') throw new Error('Connection interrupted'); }});
  const result = await runPublish(h.data, h.hooks);
  assert.equal(result.platforms.x.state, 'uncertain');
  assert.equal(result.platforms.xhs.state, 'published');
  assert.deepEqual(h.calls.map(x => [x.platform, x.method]), [['x', 'prepare'], ['x', 'publish'], ['xhs', 'prepare'], ['xhs', 'publish']]);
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
  test(pending.label + ' preserves that platform and completes independent work while control is retained', async t => {
    const h = await harness(t, {
      control: () => true,
      prepare: async platform => platform === 'x' ? {state: pending.state, message: pending.message} : undefined,
    });
    const result = await runPublish(h.data, h.hooks);
    assert.equal(result.platforms.x.state, pending.state);
    assert.equal(result.platforms.x.message, pending.message);
    assert.equal(result.platforms.xhs.state, 'published');
    assert.deepEqual(h.calls.map(x => [x.platform, x.method]), [['x', 'prepare'], ['xhs', 'prepare'], ['xhs', 'publish']]);
    assert.equal(h.pages.length, 2);
    assert.equal(h.activations.length, 0);
    assert.equal((await h.storedDrafts())[h.key('x')].submission_started, undefined);
    assert.ok(h.completions[0].reason.includes(pending.message));
    assertWaiting(h, result);
  });
}

test('a thrown platform verification error preserves its challenge while other approved platforms finish', async t => {
  const h = await harness(t, {prepare: async platform => { if (platform === 'x') throw new Error('请完成验证码后继续。'); }});
  const result = await runPublish(h.data, h.hooks);
  assert.equal(result.platforms.x.state, 'error');
  assert.equal(result.platforms.x.message, '请完成验证码后继续。');
  assert.equal(result.platforms.xhs.state, 'published');
  assert.deepEqual(h.calls.map(x => [x.platform, x.method]), [['x', 'prepare'], ['xhs', 'prepare'], ['xhs', 'publish']]);
  assert.equal(h.pages.length, 2);
  assertWaiting(h, result);
});

test('restoring independent drafts preserves a login page and prepares the next without submission', async t => {
  const h = await harness(t, {prepare: async platform => platform === 'x' ? {state: 'login', message: '请登录后继续。'} : undefined});
  h.data.action = 'open'; h.data.confirm_publish = false;
  h.data.actions = {x: 'open', xhs: 'open'};
  const result = await runPublish(h.data, h.hooks);
  assert.equal(result.platforms.x.state, 'login');
  assert.equal(result.platforms.xhs.state, 'ready');
  assert.deepEqual(h.calls.map(x => [x.platform, x.method, x.confirm_publish]), [['x', 'prepare', false], ['xhs', 'prepare', false]]);
  assert.equal(h.pages.length, 2);
  assert.equal((await h.storedDrafts())[h.key('xhs')].submission_started, undefined);
  assertWaiting(h, result);
});

test('user takeover before preparation prevents all platform work and hands off', async t => {
  const h = await harness(t, {control: () => false});
  const result = await runPublish(h.data, h.hooks);
  assert.deepEqual(Object.values(result.platforms).map(x => x.state), ['blocked', 'blocked']);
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
  assert.deepEqual(Object.values(result.platforms).map(x => x.state), ['blocked', 'blocked']);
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
  assert.equal(result.platforms.xhs.state, 'blocked');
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

function usePlatforms(h, platforms = Object.keys(entries), actions = {}) {
  h.data.platforms = [...platforms];
  h.data.actions = Object.fromEntries(platforms.map(platform => [platform, actions[platform] || h.data.action]));
  h.data.revisions = Object.fromEntries(platforms.map(platform => [platform, h.data.revisions[platform] || 1]));
  return h;
}

const foreignVideo = {state:'user_editing', recovery:'kuaishou_fresh_upload', message:'快手恢复了另一条视频。'};
test('foreign Kuaishou video stays intact while a separate editor publishes this upload once', async t => {
  const h = await harness(t, {prepare: async (_key, part, ctx) => {
    if (!ctx.freshUpload) return foreignVideo;
    assert.equal(ctx.draft.freshUpload, true);
    assert.equal(ctx.draft.ready, false);
    assert.equal(ctx.draft.kuaishou, undefined);
    assert.equal(part.resume_legacy_cover, undefined);
  }});
  usePlatforms(h, ['kuaishou']);
  const key = h.key('kuaishou');
  const old = h.page({href:entries.kuaishou, body:'older upload'});
  const prior = {target:old.targetId, token:'old', ready:false, kuaishou:{upload_started:true}};
  h.state.drafts[key] = structuredClone(prior);
  h.data.copy.kuaishou.resume_legacy_cover = true;
  const out = await runPublish(h.data, h.hooks);
  assert.equal(out.platforms.kuaishou.state, 'published');
  assert.equal(out.workspace.state, 'waiting_user');
  assert.equal(old.closed, false);
  assert.equal(old.body, 'older upload');
  assert.equal(h.newPageCalls, 1);
  const saved = await h.storedDrafts();
  assert.deepEqual(saved[key + '/preserved'], prior);
  assert.equal(saved[key].published, true);
  assert.notEqual(saved[key].target, old.targetId);
  assert.deepEqual(h.calls.map(c => [c.method, c.target]), [
    ['prepare',old.targetId], ['prepare',saved[key].target], ['publish',saved[key].target]]);
  await runPublish(h.data,h.hooks);
  assert.equal(h.calls.length, 3);
});

test('repeated foreign restores cannot spawn a loop, even on another retry', async t => {
  const h = await harness(t, {prepare:async (_key, _part, ctx) => {
    await ctx.page.goto(entries.kuaishou);
    ctx.draft.kuaishou = {upload_started:true};
    await ctx.saveDraft();
    return foreignVideo;
  }});
  usePlatforms(h,['kuaishou']);
  for (let i=0;i<2;i++) {
    const out = await runPublish(h.data,h.hooks);
    assert.equal(out.platforms.kuaishou.state,'user_editing');
    assert.equal(h.newPageCalls,2);
    assert.equal(h.calls.some(c => c.method==='publish'),false);
  }
});

for (const scenario of ['cancelled','no control','workspace blocked','locked','ordinary user edit','prepare only']) {
  test('separate Kuaishou upload respects ' + scenario, async t => {
    const h = await harness(t, {initialBlank:true,
      control:async (_, {count}) => scenario!=='no control' || count===1,
      prepare:async (_key,_part,ctx) => {
        await ctx.page.goto(entries.kuaishou);
        ctx.draft.kuaishou = {upload_started:true};
        if (scenario==='locked') ctx.draft.submission_started=true;
        if (scenario==='cancelled') await writeFile(h.data.cancel_file, '{"cancel":true}');
        if (scenario==='ordinary user edit') return {state:'user_editing'};
        if (scenario==='workspace blocked') return {...foreignVideo, workspace_blocked:true};
        if (!ctx.freshUpload) return foreignVideo;
      }});
    if (scenario==='prepare only') { h.data.action='prepare'; h.data.confirm_publish=false; }
    usePlatforms(h,['kuaishou']);
    const result = await runPublish(h.data,h.hooks);
    assert.equal(h.calls.some(c=>c.method==='publish'),false);
    assert.equal(h.newPageCalls,scenario==='prepare only'?1:0);
    if (scenario==='prepare only') assert.equal(result.platforms.kuaishou.state,'ready');
  });
}

test('six prepare-only platforms share one retained Space after their original drafts are saved', async t => {
  const h = await harness(t, {initialBlank: true});
  h.data.action = 'prepare'; h.data.confirm_publish = false;
  usePlatforms(h);
  const result = await runPublish(h.data, h.hooks);
  assert.deepEqual(Object.keys(result.platforms), Object.keys(entries));
  assert.deepEqual(Object.values(result.platforms).map(part => part.state), Array(6).fill('ready'));
  assert.deepEqual(h.calls.map(({platform, method, confirm_publish}) => [platform, method, confirm_publish]),
    Object.keys(entries).map(platform => [platform, 'prepare', false]));
  assert.equal(h.workspaceCalls, 1);
  assert.equal(h.newPageCalls, 5, 'the first platform reuses the owned blank tab');
  assert.deepEqual(h.pages.map(page => page.href), Object.values(entries));
  const drafts = await h.storedDrafts();
  for (const platform of h.data.platforms) {
    assert.equal(drafts[h.key(platform)].ready, true);
    assert.equal(drafts[h.key(platform)].submission_started, undefined);
    assert.equal(drafts[h.key(platform)].published, undefined);
  }
  assert.deepEqual((await h.stored()).sourceSpaces, h.sourceRecords);
  assertWaiting(h, result);
  assert.equal(h.activations.length, 0);
});

test('prepared Bilibili Channels and Kuaishou editors survive a separate publish request and submit once', async t => {
  for (const platform of ['bilibili', 'channels', 'kuaishou']) {
    await t.test(platform, async t => {
      let uploads = 0;
      const h = await harness(t, {prepare: async (selected, part, ctx) => {
        assert.equal(selected, platform);
        if (ctx.draft.ready) {
          assert.equal(ctx.page.body, 'Prepared media and reviewed copy');
          assert.equal(ctx.draft[platform].upload_started, true);
        } else {
          uploads++;
          ctx.page.body = 'Prepared media and reviewed copy';
          ctx.draft[platform] = {upload_started: true, media_ready: true};
        }
      }});
      h.data.action = 'prepare'; h.data.confirm_publish = false;
      usePlatforms(h, [platform]);
      const prepared = await runPublish(h.data, h.hooks);
      assert.equal(prepared.platforms[platform].state, 'ready');
      assertWaiting(h, prepared);
      const saved = await h.storedDrafts(), target = saved[h.key(platform)].target;
      assert.equal(saved[h.key(platform)].submission_started, undefined);
      assert.equal(h.calls.some(call => call.method === 'publish'), false);
      // The next command uses the saved record, as a fresh publisher process does.
      h.state.drafts = structuredClone(saved);
      h.data.action = 'publish'; h.data.confirm_publish = true;
      usePlatforms(h, [platform]);
      const published = await runPublish(h.data, h.hooks);
      assert.equal(published.platforms[platform].state, 'published');
      assert.equal(published.workspace.state, 'closed');
      assert.deepEqual(h.calls.map(call => [call.method, call.confirm_publish]), [
        ['prepare', false], ['prepare', true], ['publish', true],
      ]);
      assert.ok(h.calls.every(call => call.target === target));
      assert.equal(h.newPageCalls, 1); assert.equal(h.pages.length, 1); assert.equal(uploads, 1);
      assert.equal(h.pages[0].closed, true);
      assert.deepEqual(h.completions.map(item => item.mode), ['handoff', 'close']);
      assert.equal(h.activations.length, 0);
      const repeated = await runPublish(h.data, h.hooks);
      assert.equal(repeated.platforms[platform].state, 'published');
      assert.equal(h.calls.filter(call => call.method === 'publish').length, 1);
      assert.equal(h.newPageCalls, 1); assert.equal(uploads, 1);
      assert.equal((await h.storedDrafts())[h.key(platform)].url, publicUrls[platform]);
    });
  }
});

test('temporary failures after upload retain their editor while every independent platform publishes', async t => {
  for (const interrupted of ['kuaishou', 'bilibili', 'channels']) {
    for (const mode of ['result', 'exception']) {
      await t.test(interrupted + ' ' + mode, async t => {
        const message = 'Temporary native form read failure';
        const h = await harness(t, {prepare: async (platform, part, ctx) => {
          if (platform !== interrupted) return;
          await ctx.page.goto(entries[platform]);
          ctx.page.body = 'Uploaded video and existing copy';
          ctx.draft[platform] = {upload_started: true, last_text: ctx.page.body};
          await ctx.saveDraft();
          if (mode === 'exception') throw new Error(message);
          return {state: 'error', message};
        }});
        usePlatforms(h);
        const result = await runPublish(h.data, h.hooks), drafts = await h.storedDrafts();
        assert.equal(result.platforms[interrupted].state, 'error');
        assert.equal(result.platforms[interrupted].message, message);
        assert.equal(drafts[h.key(interrupted)][interrupted].upload_started, true);
        assert.equal(drafts[h.key(interrupted)].submission_started, undefined);
        assert.equal(h.calls.some(call => call.platform === interrupted && call.method === 'publish'), false);
        const failedPage = h.pages.find(page => page.targetId === drafts[h.key(interrupted)].target);
        assert.equal(failedPage.href, entries[interrupted]);
        assert.equal(failedPage.body, 'Uploaded video and existing copy');
        for (const platform of h.data.platforms.filter(value => value !== interrupted)) {
          assert.equal(result.platforms[platform].state, 'published');
          assert.equal(drafts[h.key(platform)].url, publicUrls[platform]);
          assert.equal(h.calls.filter(call => call.platform === platform && call.method === 'publish').length, 1);
        }
        assert.match(h.completions[0].reason, /Temporary native form read failure/);
        assert.equal(h.activations.length, 0);
        assertWaiting(h, result);
      });
    }
  }
});

test('published work closes despite historical ready drafts whose targets no longer exist', async t => {
  const h = await harness(t), historical = {};
  usePlatforms(h);
  for (const platform of ['bilibili', 'channels', 'kuaishou']) {
    const key = h.key(platform, 0);
    historical[key] = {target: 'closed-historical-' + platform, ready: true,
      [platform]: {upload_started: true, last_text: 'Earlier revision'}};
    h.state.drafts[key] = structuredClone(historical[key]);
  }
  const result = await runPublish(h.data, h.hooks), drafts = await h.storedDrafts();
  assert.ok(Object.values(result.platforms).every(value => value.state === 'published'));
  assert.equal(h.calls.filter(call => call.method === 'publish').length, 6);
  for (const [key, value] of Object.entries(historical)) assert.deepEqual(drafts[key], value);
  assertClosed(h, result);
});

test('six mixed intents publish only explicitly selected platforms and preserve every other draft', async t => {
  const h = await harness(t);
  const targets = new Set(['xhs', 'douyin', 'bilibili']);
  usePlatforms(h, Object.keys(entries), Object.fromEntries(
    Object.keys(entries).map(platform => [platform, targets.has(platform) ? 'publish' : 'prepare'])));
  const result = await runPublish(h.data, h.hooks);
  assert.deepEqual(h.calls.filter(call => call.method === 'publish').map(call => call.platform), [...targets]);
  for (const platform of h.data.platforms) {
    const calls = h.calls.filter(call => call.platform === platform);
    assert.deepEqual(calls.map(call => call.method), targets.has(platform) ? ['prepare', 'publish'] : ['prepare']);
    assert.ok(calls.every(call => call.confirm_publish === targets.has(platform)));
    assert.equal(result.platforms[platform].state, targets.has(platform) ? 'published' : 'ready');
  }
  const drafts = await h.storedDrafts();
  for (const platform of h.data.platforms) {
    assert.equal(drafts[h.key(platform)].submission_started, targets.has(platform) ? true : undefined);
    if (targets.has(platform)) assert.equal(drafts[h.key(platform)].url, publicUrls[platform]);
  }
  assertWaiting(h, result);
  assert.equal(h.activations.length, 0);
});

test('one ordinary new-platform preparation failure does not prevent the other five receipts', async t => {
  const h = await harness(t, {prepare: async platform => {
    if (platform === 'douyin') throw new Error('Temporary upload service failure');
  }});
  usePlatforms(h);
  const result = await runPublish(h.data, h.hooks);
  const published = Object.keys(entries).filter(platform => platform !== 'douyin');
  assert.equal(result.platforms.douyin.state, 'error');
  assert.equal(result.platforms.douyin.message, 'Temporary upload service failure');
  assert.deepEqual(h.calls.filter(call => call.method === 'publish').map(call => call.platform), published);
  const drafts = await h.storedDrafts();
  for (const platform of published) {
    assert.equal(result.platforms[platform].state, 'published');
    assert.equal(result.platforms[platform].url, publicUrls[platform]);
    assert.equal(drafts[h.key(platform)].url, publicUrls[platform]);
  }
  assert.equal(drafts[h.key('douyin')].submission_started, undefined);
  assertClosed(h, result);
});

for (const pending of [
  {state: 'login', stage: 'prepare', message: '请登录快手后继续。'},
  {state: 'user_editing', stage: 'prepare', message: '已保留你的修改，请完成编辑。'},
  {state: 'uncertain', stage: 'publish', message: '提交结果待核对。'},
]) {
  test('six-platform ' + pending.state + ' stays local while all other approved platforms finish', async t => {
    const h = await harness(t, {
      [pending.stage]: async platform => platform === 'kuaishou'
        ? {state: pending.state, message: pending.message} : undefined,
    });
    usePlatforms(h);
    const result = await runPublish(h.data, h.hooks);
    const drafts = await h.storedDrafts();
    for (const platform of ['x', 'xhs', 'douyin']) {
      assert.equal(result.platforms[platform].state, 'published');
      assert.equal(result.platforms[platform].url, publicUrls[platform]);
      assert.equal(drafts[h.key(platform)].published, true);
      assert.equal(drafts[h.key(platform)].url, publicUrls[platform]);
    }
    assert.equal(result.platforms.kuaishou.state, pending.state);
    assert.equal(result.platforms.kuaishou.message, pending.message);
    assert.equal(drafts[h.key('kuaishou')].submission_started, pending.stage === 'publish' ? true : undefined);
    for (const platform of ['bilibili', 'channels']) {
      assert.equal(result.platforms[platform].state, 'published');
      assert.equal(drafts[h.key(platform)].published, true);
      assert.equal(h.calls.filter(call => call.platform === platform && call.method === 'publish').length, 1);
    }
    assert.equal(h.pages.length, 6);
    assert.deepEqual((await h.stored()).sourceSpaces, h.sourceRecords);
    assertWaiting(h, result);
  });
}

test('six-platform cancellation keeps submitted receipts and never opens later composers', async t => {
  const h = await harness(t, {publish: async (platform, part, ctx, {data}) => {
    if (platform !== 'douyin') return;
    ctx.draft.published = true; ctx.draft.url = publicUrls[platform]; await ctx.saveDraft();
    await writeFile(data.cancel_file, JSON.stringify({cancel: true}));
    return {state: 'published', url: publicUrls[platform]};
  }});
  usePlatforms(h);
  const result = await runPublish(h.data, h.hooks);
  const drafts = await h.storedDrafts();
  for (const platform of ['x', 'xhs', 'douyin']) {
    assert.equal(result.platforms[platform].state, 'published');
    assert.equal(drafts[h.key(platform)].url, publicUrls[platform]);
  }
  for (const platform of ['kuaishou', 'bilibili', 'channels']) {
    assert.equal(result.platforms[platform].state, 'cancelled');
    assert.equal(drafts[h.key(platform)], undefined);
    assert.equal(h.calls.some(call => call.platform === platform), false);
  }
  assert.equal(h.pages.length, 3);
  assertClosed(h, result);
});

test('a subset retry skips an included published platform and leaves all unrequested receipts unchanged', async t => {
  const h = await harness(t);
  const original = {};
  for (const platform of Object.keys(entries)) {
    const key = h.data.draft_key + '/' + platform + '/1';
    const published = !['douyin', 'bilibili'].includes(platform);
    h.state.drafts[key] = {
      target: 'old-' + platform, token: 'token-' + platform, ready: published,
      ...(published ? {published: true, submission_started: true, url: publicUrls[platform]} : {}),
    };
    original[key] = structuredClone(h.state.drafts[key]);
  }
  usePlatforms(h, ['xhs', 'douyin', 'bilibili']);
  const result = await runPublish(h.data, h.hooks);
  assert.deepEqual(Object.keys(result.platforms), ['xhs', 'douyin', 'bilibili']);
  assert.deepEqual(h.calls.map(call => [call.platform, call.method]), [
    ['douyin', 'prepare'], ['douyin', 'publish'], ['bilibili', 'prepare'], ['bilibili', 'publish'],
  ]);
  const drafts = await h.storedDrafts();
  for (const platform of ['x', 'xhs', 'kuaishou', 'channels']) {
    const key = h.data.draft_key + '/' + platform + '/1';
    assert.deepEqual(drafts[key], original[key], 'receipt must remain intact for ' + platform);
  }
  for (const platform of ['douyin', 'bilibili']) {
    assert.equal(drafts[h.key(platform)].published, true);
    assert.equal(drafts[h.key(platform)].url, publicUrls[platform]);
  }
  assert.equal(h.pages.length, 2);
  assertClosed(h, result);
});

test('new platforms never reuse a stale draft tab with a lookalike, credential-bearing, or cross-platform URL', async t => {
  for (const platform of Object.keys(entries).slice(2)) {
    const own = new URL(entries[platform]);
    for (const [label, href] of [
      ['lookalike', 'https://' + own.host + '.example.invalid/compose'],
      ['credentials', 'https://elsewhere.example@' + own.host + '/compose'],
      ['cross-platform', entries.x],
    ]) {
      await t.test(platform + ' ' + label, async t => {
        const h = await harness(t);
        h.data.action = 'prepare'; h.data.confirm_publish = false;
        usePlatforms(h, [platform]);
        const stale = h.page({href, managed: false, openedBy: 'user', body: 'Keep my existing work'});
        h.state.drafts[h.key(platform)] = {target: stale.targetId, token: 'old', ready: true};
        const result = await runPublish(h.data, h.hooks);
        assert.equal(result.platforms[platform].state, 'ready');
        assert.equal(h.calls.length, 1);
        assert.notEqual(h.calls[0].target, stale.targetId);
        assert.equal(stale.body, 'Keep my existing work');
        assert.equal(stale.href, href);
        assert.equal(stale.managed, false);
        assert.equal(stale.closed, false);
        assert.equal(h.pages.length, 2);
        assert.equal(h.pages[1].href, entries[platform]);
        assert.equal(h.pages[1].closed, false);
        assertWaiting(h, result);
        assert.equal(h.activations.length, 0);
      });
    }
  }
});

test('opening a submitted new-platform draft validates its receipt URL before navigation', async t => {
  const reviews = {
    douyin: 'https://creator.douyin.com/creator-micro/content/manage',
    kuaishou: 'https://cp.kuaishou.com/article/manage/video',
    bilibili: 'https://member.bilibili.com/platform/upload-manager/article',
    channels: 'https://channels.weixin.qq.com/platform/post/list',
  };
  for (const platform of Object.keys(reviews)) {
    const own = new URL(entries[platform]);
    for (const [label, url, expected] of [
      ['official receipt', publicUrls[platform], publicUrls[platform]],
      ['lookalike receipt', 'https://' + own.host + '.example.invalid/receipt', reviews[platform]],
      ['cross-platform receipt', publicUrls.x, reviews[platform]],
      ['script receipt', 'javascript:alert(1)', reviews[platform]],
    ]) {
      await t.test(platform + ' ' + label, async t => {
        const h = await harness(t);
        h.data.action = 'open'; h.data.confirm_publish = false;
        usePlatforms(h, [platform]);
        h.state.drafts[h.key(platform)] = {target: 'closed-' + platform, token: 'existing',
          submission_started: true, published: true, url};
        const result = await runPublish(h.data, h.hooks);
        assert.deepEqual(h.calls, [], 'viewing a receipt must never prepare or publish');
        assert.equal(h.pages.length, 1);
        assert.equal(h.pages[0].href, expected);
        assert.deepEqual(h.navigations.map(item => item.url), [expected]);
        const draft = (await h.storedDrafts())[h.key(platform)];
        assert.equal(draft.submission_started, true);
        assert.equal(draft.published, true);
        assertWaiting(h, result);
      });
    }
  }
});

test('invalid expanded-platform requests are rejected before creating a workspace', async t => {
  const h = await harness(t);
  usePlatforms(h);
  for (const mutate of [
    value => { value.platforms.push('x'); },
    value => { value.platforms[5] = 'unknown'; },
    value => { delete value.copy.channels; },
    value => { delete value.actions.bilibili; },
    value => { value.actions.kuaishou = 'open'; },
    value => { value.confirm_publish = false; },
  ]) {
    const value = structuredClone(h.data);
    mutate(value);
    await assert.rejects(runPublish(value, h.hooks), /发布请求不完整/);
  }
  assert.equal(h.workspaceCalls, 0);
  assert.deepEqual(h.calls, []);
});

function savedVideoDraft(platform, updates = {}) {
  return {
    target: 'closed-' + platform, token: 'saved-token-' + platform, ready: true,
    [platform]: {request_hash: 'saved-request-' + platform, last_title: '保留原作者的作品效果',
      last_text: '完整推荐内容\n\n素材来源：https://x.com/artist/status/1234567890123456789',
      media_signature: 'verified-video-' + platform, cover_signature: 'verified-cover-' + platform,
      settings_signature: 'verified-settings-' + platform},
    ...updates,
  };
}

function legacyKuaishouBodyDraft(patch = {}) {
  return {target:'closed-legacy-kuaishou',token:'legacy-original-token',ready:false,
    kuaishou:{request_hash:'a'.repeat(64),upload_started:true,media_ready:true,
      operation_pending:'body',last_title:'',last_text:'',tags_done:0,
      cover_signature:JSON.stringify(['nullimage/png;base64,AAAA']),
      media_signature:'verified-video-kuaishou',settings_signature:'verified-settings-kuaishou',
      ...patch}};
}

test('a strict same-revision Kuaishou body snapshot survives repeated target loss without nesting', async t => {
  const seen=[];
  const h=await harness(t,{prepare:async(platform,part,ctx)=>{
    seen.push({candidate:structuredClone(ctx.resumeDraft),target:ctx.draft.target,token:ctx.draft.token});
    await ctx.page.goto(entries[platform]);
    return {state:'user_editing',message:'需要核对原生快手草稿。'};
  }});
  usePlatforms(h,['kuaishou']);
  const original=legacyKuaishouBodyDraft(),key=h.key('kuaishou');
  h.state.drafts[key]=structuredClone(original);
  for(let attempt=0;attempt<3;attempt++) {
    const result=await runPublish(h.data,h.hooks);
    assert.equal(result.platforms.kuaishou.state,'user_editing');
    assert.equal(result.workspace.state,'waiting_user');
    const saved=(await h.storedDrafts())[key];
    assert.deepEqual(saved.resumeDraft,original);
    assert.equal(saved.resumeDraft.resumeDraft,undefined);
    assert.equal(saved.submission_started,undefined);
    assert.notEqual(saved.token,original.token);assert.notEqual(saved.target,original.target);
    assert.equal(seen[attempt].target,saved.target);assert.equal(seen[attempt].token,saved.token);
    assert.deepEqual(seen[attempt].candidate,{...original,resumeDraft:undefined});
    // Simulate a browser restart between commands, not a runner closing a viable editor.
    h.pages.at(-1).closed=true;
    h.state.drafts=await h.storedDrafts();
  }
  assert.equal(new Set(seen.map(value=>value.target)).size,3);
  assert.equal(h.calls.some(call=>call.method==='publish'),false);
});

test('legacy-cover review proof follows the original editor but is not reissued on a replacement target', async t => {
  const observed=[],proof='c'.repeat(64);
  const h=await harness(t,{prepare:async(platform,part,ctx)=>{
    observed.push({target:ctx.draft.target,proof:ctx.draft.legacy_cover_review,grant:part.resume_legacy_cover});
    if((await ctx.page.url())==='about:blank')await ctx.page.goto(entries[platform]);
    ctx.draft.legacy_cover_review=proof;
    await ctx.saveDraft();
    return {state:'user_editing',message:'Review platform cover'};
  }});
  usePlatforms(h,['kuaishou']);
  const original=legacyKuaishouBodyDraft(),key=h.key('kuaishou');
  h.state.drafts[key]=structuredClone(original);
  await runPublish(h.data,h.hooks);
  h.data.copy.kuaishou.resume_legacy_cover=true;
  h.state.drafts=await h.storedDrafts();
  await runPublish(h.data,h.hooks);
  h.pages.at(-1).closed=true;
  h.state.drafts=await h.storedDrafts();
  await runPublish(h.data,h.hooks);
  assert.equal(observed.length,3);
  assert.equal(observed[0].target,observed[1].target);
  assert.notEqual(observed[1].target,observed[2].target);
  assert.deepEqual(observed.map(value=>value.proof),[undefined,proof,undefined]);
  assert.deepEqual(observed.map(value=>value.grant),[undefined,true,true]);
  assert.deepEqual((await h.storedDrafts())[key].resumeDraft,original);
  assert.equal(h.calls.some(value=>value.method==='publish'),false);
});

test('legacy body recovery cannot replace saved candidates or cross platform, revision and lock boundaries', async t => {
  for(const scenario of [
    {name:'existing resume',resume:true},
    {name:'different revision',revision:2},
    {name:'different task',otherKey:true},
    {name:'Douyin',platform:'douyin'},
    {name:'Bilibili',platform:'bilibili'},
    {name:'Channels',platform:'channels'},
    {name:'unfinished cover',patch:{operation_pending:'cover'}},
    {name:'pending tag',patch:{operation_pending:'tag',tags_done:1}},
    {name:'already wrote body',patch:{body_done:true}},
    {name:'already submitted',locked:true},
    {name:'already published',locked:true,published:true},
  ])await t.test(scenario.name,async t=>{
    const seen=[],platform=scenario.platform||'kuaishou';
    const h=await harness(t,{prepare:async(selected,part,ctx)=>{
      seen.push(structuredClone(ctx.resumeDraft));
      return {state:'user_editing',message:'Review native page'};
    }});
    usePlatforms(h,[platform]);
    const original=legacyKuaishouBodyDraft(scenario.patch);
    if(scenario.resume)original.resumeDraft=savedVideoDraft('kuaishou');
    if(scenario.locked)original.submission_started=true;
    if(scenario.published)original.published=true;
    const key=scenario.otherKey?h.data.draft_key+'-different/kuaishou/1':h.key(platform);
    h.state.drafts[key]=structuredClone(original);
    if(scenario.revision)h.data.revisions[platform]=scenario.revision;
    const result=await runPublish(h.data,h.hooks);
    if(scenario.locked) {
      assert.equal(result.platforms[platform].state,scenario.published?'published':'uncertain');
      assert.deepEqual(seen,[]);assert.equal(h.newPageCalls,0);
      assert.deepEqual((await h.storedDrafts())[key],original);
    } else {
      assert.equal(result.platforms[platform].state,'user_editing');
      assert.deepEqual(seen,[scenario.resume?{...original.resumeDraft,resumeDraft:undefined}:undefined]);
      const drafts=await h.storedDrafts();
      assert.deepEqual(drafts[h.key(platform)].resumeDraft,original.resumeDraft);
      if(scenario.revision||scenario.otherKey)assert.deepEqual(drafts[key],original);
    }
    assert.equal(h.calls.some(call=>call.method==='publish'),false);
  });
});

test('legacy-cover approval reaches only the explicitly authorized Kuaishou publish intent', async t => {
  for(const scenario of [
    {name:'explicit publish',action:'publish',grant:true,allowed:true},
    {name:'mixed with preparation',action:'publish',intent:'prepare',grant:true},
    {name:'prepare only',action:'prepare',grant:true},
    {name:'open only',action:'open',grant:true},
    {name:'missing approval',action:'publish'},
    {name:'truthy string',action:'publish',grant:'true'},
    {name:'explicit denial',action:'publish',grant:false},
  ])await t.test(scenario.name,async t=>{
    const seen=[];
    const observe=stage=>async(platform,part)=>{
      seen.push({platform,stage,grant:part.resume_legacy_cover,confirm:part.confirm_publish});
    };
    const h=await harness(t,{prepare:observe('prepare'),publish:observe('publish')});
    h.data.action=scenario.action;h.data.confirm_publish=scenario.action==='publish';
    usePlatforms(h,['kuaishou','bilibili','channels','douyin'],{kuaishou:scenario.intent||scenario.action});
    for(const platform of h.data.platforms)if(scenario.grant!==undefined)h.data.copy[platform].resume_legacy_cover=scenario.grant;
    const result=await runPublish(h.data,h.hooks);
    assert.equal(seen.filter(value=>value.stage==='prepare').length,4);
    for(const value of seen) {
      const expected=value.platform==='kuaishou'&&scenario.allowed===true;
      assert.equal(value.grant,expected?true:undefined);
      assert.equal(value.confirm,h.data.actions[value.platform]==='publish');
    }
    assert.equal(seen.filter(value=>value.platform==='kuaishou'&&value.stage==='publish').length,
      h.data.actions.kuaishou==='publish'?1:0);
    assert.equal(result.platforms.kuaishou.state,h.data.actions.kuaishou==='publish'?'published':'ready');
  });
});

test('same-revision ready short-video drafts are passed as a persisted resume candidate to a new page', async t => {
  for (const platform of ['douyin', 'kuaishou']) {
    await t.test(platform, async t => {
      const seen = [];
      const h = await harness(t, {prepare: async (selected, part, ctx) => {
        seen.push({selected, resume: structuredClone(ctx.resumeDraft), target: ctx.draft.target, token: ctx.draft.token});
      }});
      h.data.action = 'prepare'; h.data.confirm_publish = false;
      usePlatforms(h, [platform]);
      const original = savedVideoDraft(platform);
      h.state.drafts[h.key(platform)] = structuredClone(original);
      const result = await runPublish(h.data, h.hooks);
      assert.equal(seen.length, 1);
      assert.equal(seen[0].selected, platform);
      assert.notEqual(seen[0].target, original.target);
      assert.notEqual(seen[0].token, original.token);
      assert.deepEqual(seen[0].resume, {...original, resumeDraft: undefined});
      assert.equal(result.platforms[platform].state, 'ready');
      assert.deepEqual(h.calls.map(call => call.method), ['prepare']);
      const saved = (await h.storedDrafts())[h.key(platform)];
      assert.deepEqual(saved.resumeDraft, original);
      assert.equal(saved.submission_started, undefined);
      assertWaiting(h, result);
      assert.equal(h.activations.length, 0);
    });
  }
});

test('resume candidates never cross a draft key, revision, unfinished draft or another platform', async t => {
  const cases = [
    {name: 'different revision', platform: 'douyin', revision: 2},
    {name: 'different task key', platform: 'kuaishou', otherKey: true},
    {name: 'unfinished Douyin draft', platform: 'douyin', ready: false},
    {name: 'unfinished Kuaishou draft', platform: 'kuaishou', ready: false},
    ...['x', 'xhs', 'bilibili', 'channels'].map(platform => ({name: platform + ' does not opt into native resume', platform})),
  ];
  for (const scenario of cases) {
    await t.test(scenario.name, async t => {
      const seen = [];
      const h = await harness(t, {prepare: async (platform, part, ctx) => { seen.push(ctx.resumeDraft); }});
      h.data.action = 'prepare'; h.data.confirm_publish = false;
      usePlatforms(h, [scenario.platform]);
      const original = savedVideoDraft(scenario.platform, {ready: scenario.ready !== false});
      const originalKey = scenario.otherKey
        ? h.data.draft_key + '-another-task/' + scenario.platform + '/1' : h.key(scenario.platform);
      h.state.drafts[originalKey] = structuredClone(original);
      if (scenario.revision) h.data.revisions[scenario.platform] = scenario.revision;
      const result = await runPublish(h.data, h.hooks);
      assert.deepEqual(seen, [undefined]);
      const drafts = await h.storedDrafts();
      assert.equal(drafts[h.key(scenario.platform)].resumeDraft, undefined);
      if (scenario.revision || scenario.otherKey) assert.deepEqual(drafts[originalKey], original);
      assert.equal(result.platforms[scenario.platform].state, 'ready');
      assertWaiting(h, result);
      assert.equal(h.activations.length, 0);
    });
  }
});

test('repeated failed short-video restores keep one live editor and one original resume snapshot', async t => {
  for (const platform of ['douyin', 'kuaishou']) {
    await t.test(platform, async t => {
      const seen = [];
      const h = await harness(t, {prepare: async (selected, part, ctx) => {
        seen.push(structuredClone(ctx.resumeDraft));
        if ((await ctx.page.url()) === 'about:blank') await ctx.page.goto(entries[selected]);
        return {state: 'error', message: 'Temporary service failure before restore'};
      }});
      h.data.action = 'prepare'; h.data.confirm_publish = false;
      usePlatforms(h, [platform]);
      const original = savedVideoDraft(platform);
      h.state.drafts[h.key(platform)] = structuredClone(original);
      const targets = [];
      for (let attempt = 0; attempt < 3; attempt++) {
        const result = await runPublish(h.data, h.hooks);
        assert.equal(result.platforms[platform].state, 'error');
        assert.equal(result.workspace.state, 'waiting_user');
        const draft = (await h.storedDrafts())[h.key(platform)];
        targets.push(draft.target);
        assert.equal(draft.ready, false);
        assert.deepEqual(draft.resumeDraft, original);
        assert.equal(draft.resumeDraft.resumeDraft, undefined);
        assert.equal(draft.submission_started, undefined);
      }
      assert.equal(new Set(targets).size, 1);
      assert.deepEqual(seen, Array.from({length: 3}, () => ({...original, resumeDraft: undefined})));
      assert.equal(h.newPageCalls, 1);
      assert.equal(h.workspaceCalls, 3);
      assert.equal(h.handedOff, 3);
      assert.deepEqual(h.completions.map(item => item.mode), ['handoff', 'handoff', 'handoff']);
      assert.ok(h.calls.every(call => call.method === 'prepare' && call.confirm_publish === false));
      assert.ok(h.pages.every(page => !page.closed));
      assert.equal(h.activations.length, 0);
    });
  }
});

test('a matching live short-video tab receives its saved resume snapshot without replacing the page', async t => {
  for (const platform of ['douyin', 'kuaishou']) {
    await t.test(platform, async t => {
      const seen = [];
      const h = await harness(t, {prepare: async (selected, part, ctx) => {
        seen.push({resume: structuredClone(ctx.resumeDraft), draft: ctx.draft, target: ctx.draft.target});
      }});
      h.data.action = 'prepare'; h.data.confirm_publish = false;
      usePlatforms(h, [platform]);
      const page = h.page({href: entries[platform], managed: true});
      const original = savedVideoDraft(platform);
      const pending = {target: page.targetId, token: 'new-restoration-token', ready: false,
        resumeDraft: structuredClone(original), restore_attempt: 'kept'};
      h.state.drafts[h.key(platform)] = pending;
      const result = await runPublish(h.data, h.hooks);
      assert.equal(seen.length, 1);
      assert.deepEqual(seen[0].resume, original);
      assert.equal(seen[0].draft, pending);
      assert.equal(seen[0].target, page.targetId);
      assert.equal(h.newPageCalls, 0);
      assert.deepEqual(h.navigations, []);
      assert.equal((await h.storedDrafts())[h.key(platform)].restore_attempt, 'kept');
      assertWaiting(h, result);
      assert.equal(h.activations.length, 0);
    });
  }
});

test('published and uncertain short-video submission locks take priority over ready resume candidates', async t => {
  for (const platform of ['douyin', 'kuaishou']) {
    for (const published of [true, false]) {
      await t.test(platform + (published ? ' published' : ' uncertain'), async t => {
        const h = await harness(t);
        usePlatforms(h, [platform]);
        const original = savedVideoDraft(platform, {submission_started: true, published,
          url: publicUrls[platform], resumeDraft: savedVideoDraft(platform)});
        h.state.drafts[h.key(platform)] = structuredClone(original);
        const result = await runPublish(h.data, h.hooks);
        assert.equal(result.platforms[platform].state, published ? 'published' : 'uncertain');
        assert.equal(result.platforms[platform].url, publicUrls[platform]);
        assert.deepEqual(h.calls, [], 'a submitted draft must not prepare, restore or submit again');
        assert.equal(h.newPageCalls, 0);
        assert.equal(h.pages.length, 0);
        assert.deepEqual((await h.storedDrafts())[h.key(platform)], original);
        if (published) assertClosed(h, result);
        else assertWaiting(h, result);
      });
    }
  }
});

for (const challenge of [
  {name: 'notification permission result', message: '请处理浏览器通知权限后继续。', thrown: false},
  {name: 'native permission prompt exception', message: 'Browser permission prompt requires user action.', thrown: true},
]) {
  test(challenge.name + ' hands off and stops remaining platforms even before task control changes', async t => {
    const h = await harness(t, {control: () => true, prepare: async platform => {
      if (platform !== 'douyin') return;
      if (challenge.thrown) throw new Error(challenge.message);
      return {state: 'error', message: challenge.message};
    }});
    usePlatforms(h);
    const result = await runPublish(h.data, h.hooks);
    const drafts = await h.storedDrafts();
    for (const platform of ['x', 'xhs']) {
      assert.equal(result.platforms[platform].state, 'published');
      assert.equal(drafts[h.key(platform)].url, publicUrls[platform]);
    }
    assert.equal(result.platforms.douyin.state, 'error');
    assert.equal(result.platforms.douyin.message, challenge.message);
    assert.equal(drafts[h.key('douyin')].submission_started, undefined);
    for (const platform of ['kuaishou', 'bilibili', 'channels']) {
      assert.equal(result.platforms[platform].state, 'blocked');
      assert.equal(result.platforms[platform].blocked_by, 'douyin');
      assert.ok(result.platforms[platform].message.includes(challenge.message));
      assert.equal(h.calls.some(call => call.platform === platform), false);
      assert.equal(drafts[h.key(platform)], undefined);
    }
    assert.equal(h.pages.length, 3);
    assertWaiting(h, result);
  });
}

test('a structured browser interruption stops all later platforms without claiming user edits', async t => {
  const h = await harness(t, {prepare: async platform => platform === 'kuaishou'
    ? {state:'user_editing', message:'原生浏览器需要接管。', workspace_blocked:true} : undefined});
  usePlatforms(h);
  const result = await runPublish(h.data, h.hooks);
  assert.equal(result.platforms.kuaishou.state, 'user_editing');
  for (const platform of ['bilibili','channels']) {
    assert.equal(result.platforms[platform].state, 'blocked');
    assert.equal(result.platforms[platform].blocked_by, 'kuaishou');
    assert.equal(h.calls.some(call => call.platform === platform), false);
  }
  assertWaiting(h, result);
});

test('actual loss of Space control during a local login still stops every later platform', async t => {
  let owned = true;
  const h = await harness(t, {control:() => owned, prepare:async platform => {
    assert.equal(platform,'x');
    owned = false;
    return {state:'login',message:'请登录后继续。'};
  }});
  const result = await runPublish(h.data, h.hooks);
  assert.equal(result.platforms.x.state,'login');
  assert.equal(result.platforms.xhs.state,'blocked');
  assert.equal(result.platforms.xhs.blocked_by,'workspace');
  assert.deepEqual(h.calls.map(c=>[c.platform,c.method]),[['x','prepare']]);
  assertWaiting(h,result);
});

test('multiple platform issues are handed off together after successful independent platforms finish', async t => {
  const h=await harness(t,{prepare:async platform => ({
    kuaishou:{state:'user_editing',message:'请核对已有草稿。'},
    channels:{state:'login',message:'请登录视频号助手。'},
  })[platform]});
  usePlatforms(h);
  const result=await runPublish(h.data,h.hooks);
  assert.equal(result.platforms.bilibili.state,'published');
  assert.match(h.completions[0].reason,/快手：请核对已有草稿/);
  assert.match(h.completions[0].reason,/视频号：请登录视频号助手/);
  assert.equal(h.completed,1);
  assertWaiting(h,result);
});

test('prepare-only keeps an irreplaceable ready editor while independent approved platforms finish', async t => {
  const h=await harness(t,{prepare:async(platform,part,ctx)=>{
    if(platform!=='kuaishou')return;
    ctx.draft.ready=true;await ctx.saveDraft();
    return {state:'ready',keep_draft_workspace:true,message:'快手草稿已准备，当前编辑页已保留，可继续发布。'};
  }});
  usePlatforms(h,['kuaishou','bilibili']);h.data.actions={kuaishou:'prepare',bilibili:'publish'};
  const result=await runPublish(h.data,h.hooks);
  assert.equal(result.platforms.kuaishou.state,'ready');
  assert.equal(result.platforms.kuaishou.keep_draft_workspace,true);
  assert.equal(result.platforms.bilibili.state,'published');
  assert.equal(h.calls.some(call=>call.platform==='kuaishou'&&call.method==='publish'),false);
  assert.match(h.completions[0].reason,/当前编辑页已保留/);
  assertWaiting(h,result);
});

test('direct publication is not blocked or kept open merely because a ready draft lacks a restore fingerprint', async t => {
  const h=await harness(t,{prepare:async(platform,part,ctx)=>{
    ctx.draft.ready=true;await ctx.saveDraft();
    return {state:'ready',keep_draft_workspace:true,message:'当前编辑页已保留，可继续发布。'};
  }});
  usePlatforms(h,['kuaishou']);
  const result=await runPublish(h.data,h.hooks);
  assert.equal(result.platforms.kuaishou.state,'published');
  assert.deepEqual(h.calls.map(call=>call.method),['prepare','publish']);
  assertClosed(h,result);
});

for(const interrupted of ['douyin','kuaishou','bilibili']) {
 test('a structured post-submit interruption in '+interrupted+' blocks untouched platforms even while Space ownership remains agent',async t=>{
  const h=await harness(t,{control:()=>true,publish:async platform=>platform===interrupted
   ? {state:'uncertain',message:'提交结果待核对。',workspace_blocked:true,control_required:true}:undefined});
  usePlatforms(h);
  const outcome=await runPublish(h.data,h.hooks),drafts=await h.storedDrafts(),at=h.data.platforms.indexOf(interrupted);
  assert.equal(outcome.platforms[interrupted].state,'uncertain');
  assert.equal(drafts[h.key(interrupted)].submission_started,true);
  assert.equal(drafts[h.key(interrupted)].published,undefined);
  for(const platform of h.data.platforms.slice(0,at))assert.equal(outcome.platforms[platform].state,'published');
  for(const platform of h.data.platforms.slice(at+1)) {
   assert.equal(outcome.platforms[platform].state,'blocked');
   assert.equal(outcome.platforms[platform].blocked_by,interrupted);
   assert.equal(h.calls.some(call=>call.platform===platform),false);
   assert.equal(drafts[h.key(platform)],undefined);
  }
  assertWaiting(h,outcome);
 });
}

test('six-platform queue never overlaps delayed upload, clipboard and submission operations',async t=>{
 const h=await harness(t);usePlatforms(h);
 let inFlight=0,peak=0;
 const completed=[];
 for(const platform of h.data.platforms) {
  for(const method of ['prepare','publish']) {
   const original=h.hooks.adapters[platform][method];
   h.hooks.adapters[platform][method]=async(...args)=>{
    inFlight++;peak=Math.max(peak,inFlight);
    try {
     assert.equal(inFlight,1);
     await new Promise(resolve=>setTimeout(resolve,7));
     const out=await original(...args);
     completed.push(platform+'/'+method);
     return out;
    }finally {inFlight--;}
   };
  }
 }
 const result=await runPublish(h.data,h.hooks);
 assert.equal(peak,1);
 assert.deepEqual(completed,h.data.platforms.flatMap(p=>[p+'/prepare',p+'/publish']));
 assert.deepEqual(Object.values(result.platforms).map(v=>v.state),Array(6).fill('published'));
});
