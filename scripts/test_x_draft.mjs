import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { buildDraft } from './x_draft.mjs';

function installBrowser(t) {
  const spaces = new Map();
  let nextId = 10;
  const uploads = [];
  const activations = [];
  const claims = [];
  const options = { login: false };
  function addSpace(name, createdBy) {
    const space = {
      id: ++nextId, name, createdBy, taskId: name, ownership: 'user',
      profileId: 'example-profile',
      get recentTabTitles() { return this.pages.map(page => page.title); },
      pages: [], serial: 0
    };
    function newPage() {
      assert.ok(space.pages.filter(p => p.managed).length < 8, 'managed page budget');
      const label = 'p' + ++space.serial;
      const page = {
        label, targetId: space.id + '-' + label, href: 'about:blank', title: '', body: '', video: false, managed: true,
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
        async evaluate(_, { bindToken }) {
          const available = this.href === 'https://x.com/compose/post';
          if (available && bindToken && !this.body && !this.video && !this.token) this.token = bindToken;
          return { available, token: available ? this.token : undefined, inputs: 1, text: this.body,
            anyMedia: this.video, video: this.video, canPost: this.video };
        }
      };
      page.keyboard = { async paste({text}) { page.body = options.afterPaste?.(text) ?? text; } };
      space.pages.push(page);
      return page;
    }
    space.task = {
      spaceId: space.id, page: label => space.pages.find(p => p.label === label),
      async newPage() { return newPage(); },
      async adopt(page) { page.managed = true; return page; },
      async tabs() {
        return space.pages.map(page => ({ page, title: page.title, url: page.href, label: page.managed ? page.label : null, targetId: page.targetId }));
      },
      async pages() { return space.pages.filter(page => page.managed); },
      async finish({keep}) {
        assert.deepEqual(keep, space.pages.filter(page => page.managed).map(page => page.label));
        for (const page of space.pages) page.managed = false;
        space.ownership = 'user';
      },
      async handOff() { space.ownership = 'agentDelegatedToUser'; }
    };
    space.source = newPage();
    space.source.managed = false;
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
    taskSpace: async () => { assert.fail('The draft bridge must never create a Space or claim an active one'); },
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

test('same source Space on every click, existing edits and other tabs stay intact', async t => {
  const browser = installBrowser(t);
  const file = await localFile(t);
  const home = browser.addSpace('Space', 'user');
  const legacy = browser.addSpace('X 选题草稿', 'agent');
  const oldRecord = {id: legacy.id, name: legacy.name, drafts: {old: {target: legacy.source.targetId}}};
  await writeFile(file, JSON.stringify(oldRecord));
  const other = browser.addSpace('Space', 'user');
  const existingIds = [...browser.spaces.keys()];
  const draft = (key, values) => buildDraft(browser.data(home, file, key, values));
  home.ownership = 'agentDelegatedToUser';

  assert.equal(await draft('a'), 'DRAFT_READY');
  const first = home.pages[1];
  first.body = 'Edited by the writer';
  first.video = false;
  assert.equal(await draft('a'), 'DRAFT_REOPENED');
  assert.equal(first.body, 'Edited by the writer');
  assert.equal(first.video, false);
  assert.equal(await draft('b'), 'DRAFT_READY');
  assert.deepEqual(browser.uploads, ['a.mp4', 'b.mp4']);
  assert.deepEqual(browser.activations, [first.targetId, first.targetId, home.pages[2].targetId]);

  first.href = 'https://x.com/home';
  assert.equal(await draft('a'), 'DRAFT_READY');
  assert.equal(first.href, 'https://x.com/home');
  const replacement = home.pages.at(-1);
  replacement.body = 'My unrelated new post';
  replacement.video = false;
  replacement.token = undefined;
  const before = browser.activations.length;
  assert.equal(await draft('a', {activate: false}), 'DRAFT_READY');
  assert.equal(browser.activations.length, before);
  assert.equal(replacement.body, 'My unrelated new post');
  assert.equal(replacement.video, false);

  assert.equal(await draft('live-edit'), 'DRAFT_USER_EDITING');
  assert.equal(home.pages.at(-1).body, 'User is editing while the upload runs');
  await assert.rejects(draft('interrupted'), /添加媒体/);
  assert.equal(await draft('interrupted'), 'DRAFT_READY');
  assert.equal(browser.uploads.filter(file => file === 'interrupted.mp4').length, 1);
  assert.equal(await draft('closed'), 'DRAFT_USER_EDITING');
  browser.options.login = true;
  assert.equal(await draft('signin'), 'DRAFT_LOGIN');
  const withLogin = home.pages.length;
  assert.equal(await draft('signin'), 'DRAFT_LOGIN');
  assert.equal(home.pages.length, withLogin);
  browser.options.login = false;

  // The same pick opened from another personal Space belongs to that Space alone.
  const next = browser.data(other, file, 'a');
  other.source.href = 'http://127.0.0.1:18741/index.html?pick=a';
  assert.equal(await buildDraft(next), 'DRAFT_READY');
  assert.equal(other.pages.length, 2);
  assert.deepEqual(new Set(browser.claims), new Set([home.id, other.id]));
  assert.deepEqual([...browser.spaces.keys()], existingIds);
  assert.deepEqual(legacy.pages, [legacy.source]);
  assert.equal(home.source.body, '');
  const saved = JSON.parse(await readFile(file, 'utf8'));
  assert.deepEqual(saved.drafts, oldRecord.drafts);
  assert.deepEqual(Object.keys(saved.sourceSpaces).sort(), [String(home.id), String(other.id)].sort());
  assert.notEqual(saved.sourceSpaces[home.id].drafts[next.draft_key].target, saved.sourceSpaces[other.id].drafts[next.draft_key].target);
});

test('paste preserves short lines and stops if only blank lines change', async t => {
  const browser = installBrowser(t);
  const file = await localFile(t);
  const home = browser.addSpace('Space', 'user');
  const text = '钢球撞上杯壁。\n\n裂纹从撞点往外延伸。\n\nhttps://example.org/demo';
  const draft = key => buildDraft(browser.data(home, file, key, { text }));
  const collapsed = text.replaceAll('\n\n', '\n');
  browser.options.afterPaste = pasted => {
    assert.equal(pasted, text);
    return pasted.replaceAll('\n', '\r\n');
  };
  assert.equal(await draft('original-lines'), 'DRAFT_READY');
  assert.deepEqual(browser.uploads, ['original-lines.mp4']);

  browser.options.afterPaste = () => collapsed;
  assert.equal(await draft('lost-blank-line'), 'DRAFT_USER_EDITING');
  assert.equal(home.pages.at(-1).body, collapsed);
  assert.deepEqual(browser.uploads, ['original-lines.mp4']);

  delete browser.options.afterPaste;
  await assert.rejects(draft('interrupted'), /添加媒体/);
  const edited = home.pages.at(-1);
  edited.body = collapsed;
  assert.equal(await draft('interrupted'), 'DRAFT_REOPENED');
  assert.equal(edited.body, collapsed);
  assert.deepEqual(browser.uploads, ['original-lines.mp4', 'interrupted.mp4']);
});

test('50 drafts retain 50 tabs without exhausting the managed page budget', async t => {
  const browser = installBrowser(t);
  const file = await localFile(t);
  const home = browser.addSpace('Space', 'user');
  for (let index = 0; index < 50; index++) {
    const data = browser.data(home, file, 'row-' + index, {media_file: 'live-edit.mp4'});
    assert.equal(await buildDraft(data), 'DRAFT_USER_EDITING');
  }
  assert.equal(browser.spaces.size, 1);
  assert.equal(home.pages.length, 51);
  assert.equal(home.pages.filter(p => p.managed).length, 0);
  assert.equal(home.ownership, 'user');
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
