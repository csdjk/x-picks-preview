import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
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
      id: ++nextId, name, createdBy, taskId: name, ownership: 'agent',
      pages: [], serial: 0
    };
    function newPage() {
      const label = 'p' + ++space.serial;
      const page = {
        label, targetId: space.id + '-' + label, href: 'about:blank', body: '', video: false, managed: true,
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
      page.keyboard = { async paste({text}) { page.body = text; } };
      space.pages.push(page);
      return page;
    }
    space.task = {
      spaceId: space.id, page: label => space.pages.find(p => p.label === label),
      async newPage() { return newPage(); },
      async adopt(page) { page.managed = true; return page; },
      async tabs() {
        return space.pages.map(page => ({ page, url: page.href, label: page.managed ? page.label : null, targetId: page.targetId }));
      },
      async pages() { return space.pages.filter(page => page.managed); },
      async finish({keep}) {
        assert.deepEqual(keep, space.pages.filter(page => page.managed).map(page => page.label));
        for (const page of space.pages) page.managed = false;
        space.ownership = 'user';
      },
      async handOff() { space.ownership = 'agentDelegatedToUser'; }
    };
    newPage();
    spaces.set(space.id, space);
    return space;
  }
  const control = (id, owner) => {
    const space = spaces.get(id);
    assert.equal(space.ownership, owner);
    assert.equal(space.createdBy, 'agent');
    space.ownership = 'agent';
    claims.push(id);
    return space.task;
  };
  for (const [name, fn] of Object.entries({
    listTaskSpaces: async () => [...spaces.values()],
    taskSpace: async value => typeof value === 'string' ? addSpace(value, 'agent').task : control(value, 'agent'),
    claimTaskSpace: async id => control(id, 'user'),
    takeOverTaskSpace: async id => control(id, 'agentDelegatedToUser')
  })) {
    globalThis[name] = fn;
    t.after(() => { delete globalThis[name]; });
  }
  return { spaces, uploads, activations, claims, options, addSpace };
}

test('reopen, edit, switch, close, and recover without touching other spaces or drafts', async t => {
  const browser = installBrowser(t);
  const dir = await mkdtemp(path.join(tmpdir(), 'xpicks-space-'));
  t.after(() => rm(dir, {force: true, recursive: true}));
  const file = path.join(dir, 'workspace.json');
  const data = key => ({ text: 'Draft ' + key, draft_key: key, media_file: key + '.mp4',
    mime: 'video/mp4', workspace_file: file });
  const workspace = async () => JSON.parse(await readFile(file, 'utf8'));
  const personal = browser.addSpace('X 选题草稿', 'user');
  assert.equal(await buildDraft(data('a')), 'DRAFT_READY');
  const saved = await workspace();
  const own = browser.spaces.get(saved.id);
  assert.notEqual(own.id, personal.id);
  assert.equal(own.ownership, 'user');
  const first = own.pages[0];
  first.body = 'Edited by the writer';
  first.video = false;
  assert.equal(await buildDraft(data('a')), 'DRAFT_REOPENED');
  assert.equal(first.body, 'Edited by the writer');
  assert.equal(first.video, false);
  assert.equal(await buildDraft(data('b')), 'DRAFT_READY');
  assert.equal(own.pages.length, 2);
  assert.deepEqual(browser.uploads, ['a.mp4', 'b.mp4']);
  assert.deepEqual(browser.activations, [first.targetId, first.targetId, own.pages[1].targetId]);
  // Once the user leaves the editor, do not navigate their old tab back to compose.
  first.href = 'https://x.com/home';
  own.ownership = 'agentDelegatedToUser';
  assert.equal(await buildDraft(data('a')), 'DRAFT_READY');
  assert.equal(first.href, 'https://x.com/home');
  assert.equal(first.body, 'Edited by the writer');
  assert.equal(own.pages.length, 3);
  // A different composer opened after publishing is a different document, even in the same tab and URL.
  const replacement = own.pages[2];
  replacement.body = 'My unrelated new post';
  replacement.token = undefined;
  replacement.video = false;
  const activationsBeforeQueue = browser.activations.length;
  assert.equal(await buildDraft({ ...data('a'), activate: false }), 'DRAFT_READY');
  assert.equal(browser.activations.length, activationsBeforeQueue);
  assert.equal(own.pages.length, 4);
  assert.equal(replacement.body, 'My unrelated new post');
  assert.equal(replacement.video, false);
  assert.equal(await buildDraft(data('live-edit')), 'DRAFT_USER_EDITING');
  assert.equal(own.pages.at(-1).body, 'User is editing while the upload runs');
  await assert.rejects(buildDraft(data('interrupted')), /添加媒体/);
  assert.equal(await buildDraft(data('interrupted')), 'DRAFT_READY');
  assert.equal(browser.uploads.filter(file => file === 'interrupted.mp4').length, 1);
  assert.equal(await buildDraft(data('closed')), 'DRAFT_USER_EDITING');
  browser.options.login = true;
  assert.equal(await buildDraft(data('signin')), 'DRAFT_LOGIN');
  const withLogin = own.pages.length;
  assert.equal(await buildDraft(data('signin')), 'DRAFT_LOGIN');
  assert.equal(own.pages.length, withLogin);
  browser.options.login = false;
  browser.spaces.delete(own.id);
  assert.equal(await buildDraft(data('c')), 'DRAFT_READY');
  assert.notEqual((await workspace()).id, saved.id);
  assert.ok(browser.claims.every(id => id === saved.id));
  assert.equal(personal.pages.length, 1);
  assert.equal(personal.pages[0].href, 'about:blank');
});
