import assert from 'node:assert/strict';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {runPublish} from './publish_browser.mjs';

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
  const events = [], calls = [], pages = [], navigations = [], activations = [];
  let serial = 0, workspaceCalls = 0, completed = 0, handedOff = 0;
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
  const otherRecord = {profileId: 'another-profile', drafts: {untouched: {target: 'another-target', ready: true}}};
  const record = {legacy: 'keep', sourceSpaces: {600: structuredClone(otherRecord)}};
  const state = {id: 493, profileId: 'current-profile', record, drafts: {}};
  function page({href = 'about:blank', target, managed = true, body = ''} = {}) {
    const label = 'p' + ++serial;
    const item = {
      label, targetId: target || 'target-' + serial, href, managed, body, openedBy: 'agent',
      async url() { return this.href; },
      async goto(url) { this.href = url; navigations.push({target: this.targetId, url}); },
      async cdp(method) { assert.equal(method, 'Page.bringToFront'); activations.push(this.targetId); },
    };
    pages.push(item); return item;
  }
  const task = {
    spaceId: 493,
    async tabs() { return pages.map(p => ({page: p, label: p.managed ? p.label : undefined, targetId: p.targetId, url: p.href, openedBy: p.openedBy})); },
    async pages() { return pages.filter(p => p.managed); },
    async newPage() { return page(); },
    async adopt(item) { item.managed = true; return item; },
    page(label) { const item = pages.find(p => p.label === label); assert.ok(item); return item; },
    async finish({keep}) { assert.deepEqual(keep, pages.filter(p => p.managed).map(p => p.label)); for (const p of pages) p.managed = false; },
    async handOff() { handedOff++; },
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
      ctx.draft.published = true; ctx.draft.url = publicUrls[platform]; await ctx.saveDraft();
      return {state: 'published', url: publicUrls[platform]};
    },
  }]));
  const hooks = {
    workspace: async () => { workspaceCalls++; return {task, state}; },
    adapters,
    complete: async selected => { assert.equal(selected, task); completed++; await task.finish({keep: (await task.pages()).map(p => p.label)}); },
    emit: event => events.push(event),
  };
  await writeFile(data.workspace_file, JSON.stringify(record));
  const key = (platform, revision = data.revisions[platform]) => data.draft_key + '/' + platform + '/' + revision;
  const stored = async () => JSON.parse(await readFile(data.workspace_file, 'utf8'));
  return {data, state, task, hooks, calls, pages, events, navigations, activations, page, key, stored, otherRecord,
    get workspaceCalls() { return workspaceCalls; }, get completed() { return completed; }, get handedOff() { return handedOff; }};
}

test('mixed platform actions carry only their own publication authorization', async t => {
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
  const saved = await h.stored();
  assert.deepEqual(saved.sourceSpaces[600], h.otherRecord);
  assert.deepEqual(saved.sourceSpaces[493].drafts[h.key('x', 1)], original);
  assert.equal(saved.sourceSpaces[493].drafts[h.key('x', 2)].ready, true);
  assert.equal(saved.sourceSpaces[493].drafts[h.key('xhs', 3)].published, true);
  assert.equal(h.completed, 1);
  assert.equal(h.activations.length, 0, 'background preparation/publication must not steal focus');
});

test('a cancellation before starting does not claim a Space or touch a platform', async t => {
  const h = await harness(t);
  await writeFile(h.data.cancel_file, JSON.stringify({cancel: true}));
  const result = await runPublish(h.data, h.hooks);
  assert.deepEqual(Object.values(result.platforms).map(x => x.state), ['cancelled', 'cancelled']);
  assert.equal(h.workspaceCalls, 0);
  assert.deepEqual(h.calls, []);
  assert.equal(h.pages.length, 0);
});

test('cancellation during preparation prevents that submit and the next platform', async t => {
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
  const saved = await h.stored();
  assert.equal(saved.sourceSpaces[493].drafts[h.key('x')].ready, true);
  assert.equal(saved.sourceSpaces[493].drafts[h.key('x')].submission_started, undefined);
});

test('opening a closed unsubmitted draft restores it without authorizing publication', async t => {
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
  const restored = (await h.stored()).sourceSpaces[493].drafts[h.key('xhs')];
  assert.equal(restored.target, h.pages[0].targetId);
  assert.equal(restored.ready, true);
  assert.equal(restored.submission_started, undefined);
});

test('opening an existing edited draft only activates its tab', async t => {
  const h = await harness(t);
  h.data.action = 'open'; h.data.confirm_publish = false;
  h.data.platforms = ['x']; h.data.actions = {x: 'open'};
  const p = h.page({href: entries.x, managed: false, body: 'The writer changed everything'});
  const draft = {target: p.targetId, token: 'existing', ready: true};
  h.state.drafts[h.key('x')] = draft;
  await runPublish(h.data, h.hooks);
  assert.deepEqual(h.calls, []);
  assert.deepEqual(h.navigations, []);
  assert.deepEqual(h.activations, [p.targetId]);
  assert.equal(h.pages.length, 1);
  assert.equal(p.body, 'The writer changed everything');
  assert.equal(h.state.drafts[h.key('x')], draft);
});

test('opening a closed published draft goes to its receipt and never prepares or resubmits', async t => {
  const h = await harness(t);
  h.data.action = 'open'; h.data.confirm_publish = false;
  h.data.platforms = ['xhs']; h.data.actions = {xhs: 'open'};
  h.state.drafts[h.key('xhs')] = {target: 'closed-target', token: 'old', ready: false,
    submission_started: true, published: true, url: publicUrls.xhs};
  await runPublish(h.data, h.hooks);
  assert.deepEqual(h.calls, []);
  assert.equal(h.pages[0].href, publicUrls.xhs);
  assert.equal(h.activations.length, 1);
  const saved = (await h.stored()).sourceSpaces[493].drafts[h.key('xhs')];
  assert.equal(saved.submission_started, true);
  assert.equal(saved.published, true);
});

test('opening a closed uncertain draft uses a review entry instead of an empty composer', async t => {
  const h = await harness(t);
  h.data.action = 'open'; h.data.confirm_publish = false;
  h.data.platforms = ['xhs']; h.data.actions = {xhs: 'open'};
  h.state.drafts[h.key('xhs')] = {target: 'closed-target', token: 'old', submission_started: true};
  await runPublish(h.data, h.hooks);
  assert.deepEqual(h.calls, []);
  assert.ok(h.pages[0].href.startsWith('https://creator.xiaohongshu.com/'));
  assert.ok(!h.pages[0].href.includes('/publish/publish'));
  assert.equal((await h.stored()).sourceSpaces[493].drafts[h.key('xhs')].submission_started, true);
});

test('closed submitted drafts stay locked on a repeated publish request', async t => {
  const h = await harness(t);
  h.state.drafts[h.key('x')] = {target: 'closed-x', token: 'x', submission_started: true, published: true, url: publicUrls.x};
  h.state.drafts[h.key('xhs')] = {target: 'closed-xhs', token: 'xhs', submission_started: true};
  const result = await runPublish(h.data, h.hooks);
  assert.equal(result.platforms.x.state, 'published');
  assert.equal(result.platforms.xhs.state, 'uncertain');
  assert.equal(h.pages.length, 0);
  assert.deepEqual(h.calls, []);
});

test('one platform failure leaves the other platform independent and keeps its receipt', async t => {
  const h = await harness(t, {prepare: async platform => { if (platform === 'x') throw new Error('X is unavailable'); }});
  const result = await runPublish(h.data, h.hooks);
  assert.equal(result.platforms.x.state, 'error');
  assert.equal(result.platforms.xhs.state, 'published');
  assert.equal(h.calls.filter(x => x.method === 'publish').length, 1);
  assert.equal(h.handedOff, 1);
  assert.equal((await h.stored()).sourceSpaces[493].drafts[h.key('xhs')].published, true);
});

test('a platform publish action without explicit confirmation is rejected before workspace access', async t => {
  const h = await harness(t);
  h.data.confirm_publish = false;
  await assert.rejects(runPublish(h.data, h.hooks), /发布请求不完整/);
  assert.equal(h.workspaceCalls, 0);
  assert.deepEqual(h.calls, []);
});
