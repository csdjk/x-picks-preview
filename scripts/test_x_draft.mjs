import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import {createHash} from 'node:crypto';
import { buildDraft, prepareX, publishX, openWorkspace } from './x_draft.mjs';

function installBrowser(t) {
  const spaces = new Map();
  let nextId = 10;
  const uploads = [];
  const activations = [];
  const claims = [];
  const options = { login: false };
  function addSpace(name, createdBy) {
    const space = {
      id: ++nextId, name, createdBy, taskId: name, ownership: createdBy === 'agent' ? 'agent' : 'user',
      profileId: 'example-profile',
      get recentTabTitles() { return this.pages.map(page => page.title); },
      pages: [], serial: 0
    };
    function newPage() {
      assert.ok(space.pages.filter(p => p.managed).length < 8, 'managed page budget');
      const label = 'p' + ++space.serial;
      const page = {
        label, openedBy: 'agent', targetId: space.id + '-' + label, href: 'about:blank', title: '', body: '', video: false, managed: true, window: {},
        async url() { return this.href; },
        async goto(url) { this.href = options.login ? 'https://x.com/i/flow/login' : url; },
        async cdp(method) { assert.equal(method, 'Page.bringToFront'); activations.push(this.targetId); },
        async waitForSelector() { if (this.href.endsWith('/login')) throw new Error('login required'); },
        async focus() {},
        async setInputFiles(_, [file]) {
          uploads.push(file);
          this.video = true;
          if (file === 'interrupted.mp4') throw new Error('Timed out after selecting file');
          if (file === 'closed.mp4') {
            space.pages.splice(space.pages.indexOf(this), 1);
            throw new Error('Target closed');
          }
          if (file === 'live-edit.mp4') this.body = 'User is editing while the upload runs';
        },
        async evaluate(fn, args = {}) {
          if ('nonce' in args && 'key' in args) {
            const page = this;
            const document = {
              get title() { return page.title; },
              set title(value) { page.title = value; }
            };
            // Run the real callback against a minimal DOM, including marker deletion.
            return runInNewContext('(' + fn.toString() + ')(input)', {
              window: this.window, document, input: structuredClone(args)
            });
          }
          const { bindToken } = args;
          const available = this.href === 'https://x.com/compose/post';
          if (available && bindToken && !this.body && !this.video && !this.token) this.token = bindToken;
          return { available, token: available ? this.token : undefined, inputs: 1, text: this.body,
            anyMedia: this.video, video: this.video, canPost: Boolean(this.body),
            mediaSignature: this.video ? JSON.stringify(['mock.mp4']) : null };
        }
      };
      page.keyboard = { async paste({text}) { page.body = options.afterPaste?.(text) ?? text; } };
      space.pages.push(page);
      return page;
    }
    space.task = {
      spaceId: space.id, name, page: label => space.pages.find(p => p.label === label),
      async newPage() { return newPage(); },
      async adopt(page) { page.managed = true; return page; },
      async tabs() {
        return space.pages.map(page => ({ page, title: page.title, url: page.href, label: page.managed ? page.label : null, targetId: page.targetId, openedBy: page.openedBy }));
      },
      async pages() { return space.pages.filter(page => page.managed); },
      async finish({keep}) {
        space.pages = space.pages.filter(page => keep.includes(page.label) || page.openedBy !== 'agent');
        for (const page of space.pages) page.managed = false;
        space.ownership = 'user';
        if (!space.pages.length) spaces.delete(space.id);
      },
      async handOff() { space.ownership = 'agentDelegatedToUser'; }
    };
    space.source = newPage();
    space.source.managed = createdBy === 'agent';
    space.source.openedBy = createdBy;
    spaces.set(space.id, space);
    return space;
  }
  const control = (id, owner) => {
    const space = spaces.get(id);
    assert.equal(space.ownership, owner);
    if (space.protected) throw new Error('EGO_ACCESS_DENIED');
    space.ownership = 'agent';
    claims.push(id);
    return space.task;
  };
  for (const [name, fn] of Object.entries({
    listTaskSpaces: async () => [...spaces.values()],
    taskSpace: async (nameOrId, options) => {
      const existing = typeof nameOrId === 'number' ? spaces.get(nameOrId)
        : [...spaces.values()].find(space => space.name === nameOrId);
      if (existing) {
        assert.equal(options, undefined, 'existing Spaces retain their bound browser profile');
        assert.equal(existing.ownership, 'agent'); return existing.task;
      }
      assert.equal(typeof nameOrId, 'string', 'numeric recovery never creates a Space');
      assert.deepEqual(options, {profileId: 'example-profile'}, 'new job Space uses the verified source profile');
      return addSpace(nameOrId, 'agent').task;
    },
    claimTaskSpace: async id => control(id, 'user'),
    takeOverTaskSpace: async id => control(id, 'agentDelegatedToUser')
  })) {
    globalThis[name] = fn;
    t.after(() => { delete globalThis[name]; });
  }
  let nextNonce = 0;
  function data(space, file, key, values = {}) {
    const nonce = (++nextNonce).toString(16).padStart(32, '0');
    space.source.href = 'https://csdjk.github.io/x-picks-preview/?pick=' + key;
    space.source.title = 'X 每日选题 · ' + nonce;
    return { text: 'Draft ' + key, draft_key: '2026-12-08/' + key + '/edition', media_file: key + '.mp4',
      mime: 'video/mp4', workspace_file: file, source_nonce: nonce, ...values };
  }
  return { spaces, uploads, activations, claims, options, addSpace, data };
}

async function localFile(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'xpicks-space-'));
  t.after(() => rm(dir, {force: true, recursive: true}));
  return path.join(dir, 'workspace.json');
}

async function draftSpace(browser, file, draftKey) {
  const record = JSON.parse(await readFile(file, 'utf8'));
  const key = createHash('sha256').update(draftKey).digest('hex');
  return browser.spaces.get(record.taskSpaces[key].id);
}

test('manual draft opens use one job Space and preserve the source and earlier draft Spaces', async t => {
  const browser = installBrowser(t);
  const file = await localFile(t);
  const home = browser.addSpace('Space', 'user');
  const legacy = browser.addSpace('X 选题草稿', 'agent');
  const oldRecord = {id: legacy.id, name: legacy.name, drafts: {old: {target: legacy.source.targetId}}};
  await writeFile(file, JSON.stringify(oldRecord));
  const other = browser.addSpace('Space', 'user');
  const draft = (key, values) => buildDraft(browser.data(home, file, key, values));
  const taskFor = key => draftSpace(browser, file, '2026-12-08/' + key + '/edition');
  home.ownership = 'agentDelegatedToUser';

  assert.equal(await draft('a'), 'DRAFT_READY');
  const a = await taskFor('a');
  assert.notEqual(a.id, home.id);
  assert.equal(a.pages.length, 1, 'the initial p1 is reused');
  const first = a.pages[0];
  first.body = 'Edited by the writer';
  first.video = false;
  assert.equal(await draft('a'), 'DRAFT_REOPENED');
  assert.equal((await taskFor('a')).id, a.id);
  assert.equal(first.body, 'Edited by the writer');
  assert.equal(first.video, false);
  assert.equal(await draft('b'), 'DRAFT_READY');
  const b = await taskFor('b');
  assert.notEqual(a.id, b.id);
  assert.deepEqual(browser.uploads, ['a.mp4', 'b.mp4']);
  assert.deepEqual(browser.activations, [first.targetId, first.targetId, b.pages[0].targetId]);

  first.href = 'https://x.com/home';
  assert.equal(await draft('a'), 'DRAFT_READY');
  assert.equal(first.href, 'https://x.com/home');
  const replacement = a.pages.at(-1);
  replacement.body = 'My unrelated new post';
  replacement.video = false;
  replacement.token = undefined;
  const before = browser.activations.length;
  assert.equal(await draft('a', {activate: false}), 'DRAFT_READY');
  assert.equal(browser.activations.length, before);
  assert.equal(replacement.body, 'My unrelated new post');
  assert.equal(replacement.video, false);

  assert.equal(await draft('live-edit'), 'DRAFT_USER_EDITING');
  assert.equal((await taskFor('live-edit')).pages.at(-1).body, 'User is editing while the upload runs');
  await assert.rejects(draft('interrupted'), /添加媒体/);
  assert.equal(await draft('interrupted'), 'DRAFT_READY');
  assert.equal(browser.uploads.filter(file => file === 'interrupted.mp4').length, 1);
  assert.equal(await draft('closed'), 'DRAFT_USER_EDITING');
  browser.options.login = true;
  assert.equal(await draft('signin'), 'DRAFT_LOGIN');
  const signin = await taskFor('signin');
  const withLogin = signin.pages.length;
  assert.equal(await draft('signin'), 'DRAFT_LOGIN');
  assert.equal(signin.pages.length, withLogin);
  browser.options.login = false;

  // Another authorized source can resume this job, but neither source hosts editing.
  const next = browser.data(other, file, 'a');
  other.source.href = 'http://127.0.0.1:18741/index.html?pick=a';
  assert.equal(await buildDraft(next), 'DRAFT_REOPENED');
  assert.equal((await taskFor('a')).id, a.id);
  assert.deepEqual(home.pages, [home.source]);
  assert.deepEqual(other.pages, [other.source]);
  assert.deepEqual(legacy.pages, [legacy.source]);
  assert.equal(home.source.body, '');
  assert.equal(home.ownership, 'agentDelegatedToUser');
  assert.equal(a.ownership, 'agentDelegatedToUser', 'manual review remains unfinished for the writer');
  const saved = JSON.parse(await readFile(file, 'utf8'));
  assert.deepEqual(saved.drafts, oldRecord.drafts);
  assert.equal(saved.sourceSpaces, undefined, 'legacy source records are not rewritten');
});

test('paste preserves short lines and stops if only blank lines change', async t => {
  const browser = installBrowser(t);
  const file = await localFile(t);
  const home = browser.addSpace('Space', 'user');
  const text = '钢球撞上杯壁。\n\n裂纹从撞点往外延伸。\n\nhttps://example.org/demo';
  const draft = key => buildDraft(browser.data(home, file, key, { text }));
  const taskFor = key => draftSpace(browser, file, '2026-12-08/' + key + '/edition');
  const collapsed = text.replaceAll('\n\n', '\n');
  browser.options.afterPaste = pasted => {
    assert.equal(pasted, text);
    return pasted.replaceAll('\n', '\r\n');
  };
  assert.equal(await draft('original-lines'), 'DRAFT_READY');
  assert.deepEqual(browser.uploads, ['original-lines.mp4']);

  browser.options.afterPaste = () => collapsed;
  assert.equal(await draft('lost-blank-line'), 'DRAFT_USER_EDITING');
  assert.equal((await taskFor('lost-blank-line')).pages.at(-1).body, collapsed);
  assert.deepEqual(browser.uploads, ['original-lines.mp4']);

  delete browser.options.afterPaste;
  await assert.rejects(draft('interrupted'), /添加媒体/);
  const edited = (await taskFor('interrupted')).pages.at(-1);
  edited.body = collapsed;
  assert.equal(await draft('interrupted'), 'DRAFT_REOPENED');
  assert.equal(edited.body, collapsed);
  assert.deepEqual(browser.uploads, ['original-lines.mp4', 'interrupted.mp4']);
});

test('repeated manual opens reuse the job Space without adding tabs to the source', async t => {
  const browser = installBrowser(t);
  const file = await localFile(t);
  const home = browser.addSpace('Space', 'user');
  for (let index = 0; index < 50; index++) {
    const data = browser.data(home, file, 'same-pick', {media_file: 'live-edit.mp4'});
    assert.equal(await buildDraft(data), index === 0 ? 'DRAFT_USER_EDITING' : 'DRAFT_REOPENED');
  }
  assert.equal(browser.spaces.size, 2);
  assert.equal(home.pages.length, 1);
  const dedicated = await draftSpace(browser, file, '2026-12-08/same-pick/edition');
  assert.equal(dedicated.pages.length, 1);
  assert.equal(dedicated.ownership, 'agentDelegatedToUser');
  assert.deepEqual(browser.uploads, ['live-edit.mp4']);
});

test('legacy manual opening preserves migrated submission locks and opens review without a second draft', async t => {
  const browser = installBrowser(t);
  const file = await localFile(t);
  const home = browser.addSpace('Space', 'user');
  const data = browser.data(home, file, 'submitted');
  const old = {sourceSpaces: {[home.id]: {profileId: home.profileId, drafts: {
    [data.draft_key]: {target: home.source.targetId, submission_started: true,
      expected_text: data.text, url: 'https://x.com/example/status/7'}
  }}}};
  await writeFile(file, JSON.stringify(old));
  assert.equal(await buildDraft(data), 'DRAFT_REOPENED');
  const dedicated = await draftSpace(browser, file, data.draft_key);
  assert.equal(dedicated.pages[0].href, 'https://x.com/example/status/7');
  assert.equal(dedicated.pages[0].body, '');
  assert.deepEqual(browser.uploads, []);
  const saved = JSON.parse(await readFile(file, 'utf8'));
  assert.deepEqual(saved.sourceSpaces, old.sourceSpaces);
  assert.equal(Object.values(saved.taskSpaces)[0].drafts[data.draft_key].submission_started, true);
  assert.equal(await buildDraft(browser.data(home, file, 'submitted')), 'DRAFT_REOPENED');
  assert.deepEqual(browser.uploads, []);
  assert.deepEqual(home.pages, [home.source]);
});

test('missing, ambiguous, forged, expired and busy sources fail closed', async t => {
  const browser = installBrowser(t);
  const file = await localFile(t);
  const home = browser.addSpace('Space', 'user');
  const other = browser.addSpace('Other', 'user');
  await assert.rejects(buildDraft(browser.data(home, file, 'a', {source_nonce: ''})), /刷新/);
  const duplicated = browser.data(home, file, 'a');
  other.source.title = home.source.title;
  await assert.rejects(buildDraft(duplicated), /唯一/);
  assert.equal(browser.claims.length, 0);
  other.source.title = '';
  const stale = browser.data(home, file, 'a');
  home.source.title = '';
  await assert.rejects(buildDraft(stale), /没有找到/);
  assert.equal(browser.claims.length, 0);
  for (const url of [
    'https://csdjk.github.io.evil.example/x-picks-preview/',
    'https://user@csdjk.github.io/x-picks-preview/',
    'https://csdjk.github.io/another-project/',
    'https://csdjk.github.io/x-picks-preview/index.html?pick=different',
    'http://127.0.0.1:18742/?pick=a'
  ]) {
    const data = browser.data(home, file, 'a');
    home.source.href = url;
    await assert.rejects(buildDraft(data), /核对/);
    assert.equal(home.pages.length, 1);
  }
  home.ownership = 'agent';
  await assert.rejects(buildDraft(browser.data(home, file, 'a')), /其他任务/);
  home.ownership = 'user';
  home.protected = true;
  await assert.rejects(buildDraft(browser.data(home, file, 'a')), /暂未允许/);
  assert.equal(browser.spaces.size, 2);
  assert.equal(home.pages.length, 1);
  assert.deepEqual(browser.uploads, []);
  assert.deepEqual(browser.activations, []);
});


function markedPublish(browser, space, file, key) {
  const edition = '2026-12-08T08:00:00+08:00';
  const data = browser.data(space, file, key, {
    text: 'Original action for ' + key,
    draft_key: '2026-12-08/' + key + '/' + edition,
    source_key: 'publish:' + edition + '/' + key,
    media_file: null,
    mime: null
  });
  space.source.window.__xPicksSource = {
    nonce: data.source_nonce, key: data.source_key, expires: Date.now() + 60_000,
    title: 'X 每日选题'
  };
  return data;
}

test('bound publishing marker keeps the original intent when the reader switches picks', async t => {
  const browser = installBrowser(t);
  const file = await localFile(t);
  const home = browser.addSpace('Current Space', 'user');
  const data = markedPublish(browser, home, file, 'original');
  home.source.href = 'https://csdjk.github.io/x-picks-preview/index.html?pick=next-pick';
  assert.equal(await buildDraft(data), 'DRAFT_READY');
  const dedicated = await draftSpace(browser, file, data.draft_key);
  assert.equal(home.pages.length, 1);
  assert.equal(dedicated.pages[0].body, 'Original action for original');
  assert.equal(home.source.href, 'https://csdjk.github.io/x-picks-preview/index.html?pick=next-pick');
  assert.equal(home.source.title, 'X 每日选题');
  assert.equal(home.source.window.__xPicksSource, undefined);
  const saved = JSON.parse(await readFile(file, 'utf8'));
  const item = Object.values(saved.taskSpaces)[0];
  assert.equal(item.drafts[data.draft_key].target, dedicated.pages[0].targetId);
  assert.equal(Object.keys(item.drafts).length, 1);
  assert.deepEqual(browser.claims, [home.id]);
  assert.deepEqual(browser.uploads, []);

  // A copied title cannot replay a consumed marker or create another draft.
  home.source.title = 'X 每日选题 · ' + data.source_nonce;
  await assert.rejects(buildDraft(data), /过期/);
  assert.equal(home.pages.length, 1);
  assert.equal(dedicated.pages[0].body, data.text);
});

test('local managed source tab can verify its marker after the visible pick changes', async t => {
  const browser = installBrowser(t);
  const file = await localFile(t);
  const home = browser.addSpace('Local Space', 'user');
  const data = markedPublish(browser, home, file, 'original');
  home.source.managed = true;
  home.source.href = 'http://127.0.0.1:18741/?pick=another-pick';
  const opened = await openWorkspace(data);
  assert.equal(opened.state.id, home.id);
  assert.equal(home.source.title, 'X 每日选题');
  assert.equal(home.source.window.__xPicksSource, undefined);
  assert.equal(home.pages.length, 1, 'Verifying the source cannot open a page');
  await opened.task.handOff();
});

test('missing, expired or mismatched DOM markers cannot prepare or persist a draft', async t => {
  const browser = installBrowser(t);
  const file = await localFile(t);
  const home = browser.addSpace('Source Space', 'user');
  for (const variant of ['missing', 'expired', 'wrong-key', 'wrong-nonce', 'missing-expiry']) {
    const data = markedPublish(browser, home, file, 'original');
    const marker = home.source.window.__xPicksSource;
    if (variant === 'missing') delete home.source.window.__xPicksSource;
    if (variant === 'expired') marker.expires = Date.now() - 1;
    if (variant === 'wrong-key') marker.key = 'publish:2026-12-08T08:00:00+08:00/different';
    if (variant === 'wrong-nonce') marker.nonce = 'f'.repeat(32);
    if (variant === 'missing-expiry') delete marker.expires;
    const title = home.source.title;
    await assert.rejects(buildDraft(data), /过期/, variant);
    assert.equal(home.pages.length, 1, variant + ' must not create a composer');
    assert.equal(home.source.title, title, variant + ' must not consume another action');
    assert.equal(home.ownership, 'agentDelegatedToUser');
  }
  assert.deepEqual(browser.uploads, []);
  assert.deepEqual(browser.activations, []);
  await assert.rejects(readFile(file), {code: 'ENOENT'});
});

test('a valid DOM marker cannot authorize a foreign origin or a different application path', async t => {
  const browser = installBrowser(t);
  const file = await localFile(t);
  const home = browser.addSpace('Source Space', 'user');
  for (const url of [
    'https://evil.example/x-picks-preview/',
    'https://csdjk.github.io.evil.example/x-picks-preview/',
    'https://user@csdjk.github.io/x-picks-preview/',
    'https://csdjk.github.io/another-project/?pick=original',
    'http://127.0.0.1:18742/?pick=original',
    'http://localhost:18741/not-the-workbench/'
  ]) {
    const data = markedPublish(browser, home, file, 'original');
    home.source.href = url;
    const marker = home.source.window.__xPicksSource;
    await assert.rejects(buildDraft(data), /核对/, url);
    assert.equal(home.pages.length, 1, url);
    assert.equal(home.source.window.__xPicksSource, marker, 'The foreign page marker must remain untouched');
  }
  assert.deepEqual(browser.uploads, []);
  assert.deepEqual(browser.activations, []);
});

test('ambiguous marked sources fail closed both across Spaces and within one Space', async t => {
  const browser = installBrowser(t);
  const file = await localFile(t);
  const home = browser.addSpace('Source Space', 'user');
  const other = browser.addSpace('Other Space', 'user');
  const data = markedPublish(browser, home, file, 'original');
  other.source.href = home.source.href;
  other.source.title = home.source.title;
  other.source.window.__xPicksSource = structuredClone(home.source.window.__xPicksSource);
  await assert.rejects(buildDraft(data), /唯一/);
  assert.deepEqual(browser.claims, []);
  assert.equal(home.pages.length, 1);
  assert.equal(other.pages.length, 1);

  other.source.title = '';
  const duplicate = await home.task.newPage();
  duplicate.href = home.source.href;
  duplicate.title = home.source.title;
  duplicate.window.__xPicksSource = structuredClone(home.source.window.__xPicksSource);
  await assert.rejects(buildDraft(data), /核对/);
  assert.equal(home.pages.length, 2, 'No composer may be added after an ambiguous source');
  assert.ok(home.source.window.__xPicksSource);
  assert.ok(duplicate.window.__xPicksSource);
  assert.equal(home.ownership, 'agentDelegatedToUser');
  assert.deepEqual(browser.uploads, []);
});

function adapterHarness(overrides = {}) {
  const events = [];
  const draft = {token: 'owned-editor', target: 'owned-tab'};
  const page = {
    href: 'about:blank', body: '', token: undefined, media: null, sent: false, clicks: 0, pastes: 0,
    async url() { return this.href; },
    async goto(url) { events.push('goto'); this.href = url; },
    async waitForSelector() {},
    async focus() {},
    async setInputFiles(_, [file]) { events.push('upload'); this.media = file; },
    async evaluate(fn, args) {
      if (fn.name === 'watchPostReceipt') { events.push('watch'); this.watchStarted = true; return; }
      if (fn.name === 'postReceipt') {
        if (this.receiptError) throw new Error('Connection closed');
        return {sent: this.sent, url: this.sent ? 'https://x.com/author/status/123456789' : null};
      }
      assert.equal(fn.name, 'composerState');
      const available = this.href === 'https://x.com/compose/post';
      if (available && args.bindToken && !this.body && !this.media && !this.token) this.token = args.bindToken;
      return {available, token: available ? this.token : undefined, text: this.body, inputs: 1,
        anyMedia: Boolean(this.media), image: this.media?.endsWith('.png'), video: this.media?.endsWith('.mp4'),
        mediaSignature: this.media ? JSON.stringify([this.media]) : null,
        canPost: Boolean(this.body), busy: false, rejected: Boolean(this.rejected)};
    },
    async click(selector) {
      assert.equal(selector, '[role="dialog"] [data-testid="tweetButton"]');
      assert.equal(draft.submission_started, true);
      assert.ok(events.at(-1) === 'saved-started', 'durable marker precedes click');
      this.clicks++;
      events.push('click');
      if (this.clickError) throw new Error('Click response lost');
      this.sent = true;
      this.href = 'https://x.com/home';
    }
  };
  page.keyboard = {paste: async ({text}) => { page.pastes++; page.body = text; }};
  Object.assign(page, overrides);
  const saveDraft = async () => { events.push(draft.submission_started ? 'saved-started' : 'saved'); };
  const context = {page, draft, saveDraft};
  const data = {text: '一份新发现！\n\nhttps://github.com/studio/demo', media_file: null, mime: null,
    draft_key: '2026-12-09/demo/edition', confirm_publish: true};
  return {page, draft, context, data, events};
}

test('shared X adapter prepares a text-only pick without navigating or overwriting another draft', async () => {
  const h = adapterHarness();
  assert.deepEqual(await prepareX(h.data, h.context), {state: 'ready'});
  assert.equal(h.page.body, h.data.text);
  assert.equal(h.page.media, null);
  assert.equal(h.draft.ready, true);
  assert.equal(h.events.filter(e => e === 'upload').length, 0);
  const pastes = h.page.pastes;
  h.page.body = 'User changed the text';
  assert.equal((await prepareX(h.data, h.context)).state, 'user_editing');
  assert.equal(h.page.body, 'User changed the text');
  assert.equal(h.page.pastes, pastes);
  h.page.href = 'https://x.com/other/status/999';
  assert.equal((await prepareX(h.data, h.context)).state, 'user_editing');
  assert.equal(h.page.href, 'https://x.com/other/status/999');
});

test('X publishing persists intent before one click, accepts only new receipt, and never repeats a success', async () => {
  const h = adapterHarness();
  assert.equal((await prepareX(h.data, h.context)).state, 'ready');
  const noConfirmation = await publishX({...h.data, confirm_publish: false}, h.context);
  assert.equal(noConfirmation.state, 'error');
  assert.equal(h.page.clicks, 0);
  const result = await publishX(h.data, h.context);
  assert.deepEqual(result, {state: 'published', url: 'https://x.com/author/status/123456789'});
  assert.equal(h.draft.published, true);
  assert.equal(h.page.clicks, 1);
  assert.deepEqual(await publishX(h.data, h.context), result);
  assert.equal(h.page.clicks, 1);
  const committed = h.events.indexOf('click');
  assert.equal(h.events[committed - 1], 'saved-started');
});

test('X attachment fingerprint rejects replacement after preparation', async () => {
  const h = adapterHarness();
  const data = {...h.data, media_file: 'approved.mp4', mime: 'video/mp4'};
  assert.equal((await prepareX(data, h.context)).state, 'ready');
  assert.ok(h.draft.media_signature);
  h.page.media = 'different.mp4';
  assert.equal((await publishX(data, h.context)).state, 'user_editing');
  assert.equal(h.page.clicks, 0);
  assert.equal(h.page.media, 'different.mp4');
  assert.equal((await prepareX(data, h.context)).state, 'user_editing');
  assert.equal(h.events.filter(e => e === 'upload').length, 1);
});

test('X lost click receipt remains uncertain and cannot cause duplicate publication', async () => {
  const h = adapterHarness();
  await prepareX(h.data, h.context);
  h.page.clickError = true;
  assert.equal((await publishX(h.data, h.context)).state, 'uncertain');
  assert.equal(h.draft.submission_started, true);
  assert.equal(h.page.clicks, 1);
  assert.equal((await publishX(h.data, h.context)).state, 'uncertain');
  assert.equal((await prepareX(h.data, h.context)).state, 'uncertain');
  assert.equal(h.page.clicks, 1);
});

test('X failed persistence and a replaced composer cannot publish', async () => {
  const h = adapterHarness();
  await prepareX(h.data, h.context);
  const failing = {...h.context, saveDraft: async () => { throw new Error('disk unavailable'); }};
  assert.equal((await publishX(h.data, failing)).state, 'error');
  assert.equal(h.page.clicks, 0);
  assert.equal(h.draft.submission_started, false);
  h.page.token = 'some-other-composer';
  assert.equal((await publishX(h.data, h.context)).state, 'user_editing');
  assert.equal(h.page.clicks, 0);
});

test('ready X draft preserves a body that the writer cleared', async () => {
  const h = adapterHarness();
  assert.equal((await prepareX(h.data, h.context)).state, 'ready');
  const pastes = h.page.pastes;
  h.page.body = '';
  assert.equal((await prepareX(h.data, h.context)).state, 'user_editing');
  assert.equal(h.page.body, '');
  assert.equal(h.page.pastes, pastes);
  assert.equal((await publishX(h.data, h.context)).state, 'user_editing');
  assert.equal(h.page.clicks, 0);
});

test('ready X draft preserves a deliberately removed attachment', async () => {
  const h = adapterHarness();
  const data = {...h.data, media_file: 'approved.mp4', mime: 'video/mp4'};
  assert.equal((await prepareX(data, h.context)).state, 'ready');
  h.page.media = null;
  assert.equal((await prepareX(data, h.context)).state, 'user_editing');
  assert.equal(h.page.media, null);
  assert.equal(h.events.filter(e => e === 'upload').length, 1);
  assert.equal((await publishX(data, h.context)).state, 'user_editing');
  assert.equal(h.page.clicks, 0);
});

test('text already filled stays protected after an interrupted upload', async () => {
  const h = adapterHarness({
    async setInputFiles() { throw new Error('Upload input unavailable'); },
  });
  const data = {...h.data, media_file: 'approved.mp4', mime: 'video/mp4'};
  assert.equal((await prepareX(data, h.context)).state, 'error');
  assert.equal(h.draft.text_written, true);
  assert.equal(h.draft.expected_text, data.text);
  const pastes = h.page.pastes;
  h.page.body = '';
  assert.equal((await prepareX(data, h.context)).state, 'user_editing');
  assert.equal(h.page.body, '');
  assert.equal(h.page.pastes, pastes);
});

test('confirmed rejected upload can retry after its failed attachment is removed', async () => {
  const h = adapterHarness();
  let attempts = 0;
  h.page.setInputFiles = async function (_, [file]) {
    attempts++;
    this.media = file;
    this.rejected = attempts === 1;
  };
  const data = {...h.data, media_file: 'approved.mp4', mime: 'video/mp4'};
  assert.equal((await prepareX(data, h.context)).state, 'error');
  assert.equal(h.draft.upload_failed, true);
  h.page.media = null;
  h.page.rejected = false;
  assert.equal((await prepareX(data, h.context)).state, 'ready');
  assert.equal(attempts, 2);
  assert.equal(h.page.pastes, 1);
  assert.equal(h.draft.upload_failed, false);
});
