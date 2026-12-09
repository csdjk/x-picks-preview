import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {prepareXhs, publishXhs, validateXhsInput, XHS_ENTRY_URL} from './xhs_publish.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xpicks-xhs-test-'));
const media = path.join(dir, 'sample.mp4');
fs.writeFileSync(media, Buffer.from('adapter-test-fixture'));
test.after(() => fs.rmSync(dir, {recursive: true, force: true}));
const data = () => ({title: '一张照片变成3D！', text: '居然还能绕到背后看！\n\n模型代码也开放了。', tags: [], media_file: media, mime: 'video/mp4', draft_key: 'item/edition', confirm_publish: true});

class FakePage {
  constructor(overrides = {}) {
    this.state = {
      url: XHS_ENTRY_URL, isCreator: true, login: false, success: false, resultLink: '',
      token: '', hasEditor: false, hasTitle: false, title: '', text: '', fileName: '', imageCount: 0,
      mediaPresent: false, mediaReady: false, uploadBusy: false, coverBusy: false,
      mediaSignature: 'none', coverSignature: '', settingsSignature: 'default', declaration: '添加内容类型声明',
      coverOpen: false, submitEnabled: true, errors: [], uploadAccept: '.mp4,.mov', ...overrides,
    };
    this.actions = [];
    this.keyboard = {
      paste: async ({text}) => { this.actions.push('paste'); this.state.text = text.trim(); },
      type: async text => { this.actions.push('type'); this.state.text += text; },
      press: async () => {},
    };
  }
  async evaluate(fn, arg) {
    const src = String(fn);
    if (src.includes('const readNode')) return structuredClone(this.state);
    if (src.includes("document.documentElement.setAttribute('data-xpicks-xhs-token'")) { this.state.token = arg; return; }
    throw new Error('Unexpected fake evaluation');
  }
  async goto(url) { this.actions.push('goto'); this.state.url = url; this.state.isCreator = true; }
  async waitForFunction() { return true; }
  async waitForSelector() { return true; }
  async setInputFiles(_, files) {
    this.actions.push('upload');
    this.state = {...this.state, hasEditor: true, hasTitle: true, fileName: path.basename(files[0]),
      mediaPresent: true, mediaReady: true, uploadFailed: false, errors: [], mediaSignature: 'video:1'};
  }
  async fill(_, value) { this.actions.push('fill'); this.state.title = value; }
  async focus() {}
  async click(selector) {
    this.actions.push('click:' + selector);
    if (this.beforeClick) this.beforeClick();
    if (this.clickError) throw new Error('connection lost after dispatch');
    if (this.publishSuccess) { this.state.success = true; this.state.resultLink = 'https://www.xiaohongshu.com/explore/123'; }
  }
}

function context(page = new FakePage()) {
  const writes = [];
  const ctx = {page, draft: {}, saveDraft: async () => {writes.push(structuredClone(ctx.draft));}};
  return {ctx, writes};
}
async function prepared() {
  const bundle = context();
  const input = data();
  assert.equal((await prepareXhs(input, bundle.ctx)).state, 'ready');
  return {...bundle, input};
}

test('input limits fail before touching the browser', async () => {
  const {ctx} = context();
  assert.equal((await prepareXhs({...data(), title: '字'.repeat(21)}, ctx)).state, 'error');
  assert.deepEqual(ctx.page.actions, []);
  assert.throws(() => validateXhsInput({...data(), text: '字'.repeat(1001)}), /1000/);
  assert.throws(() => validateXhsInput({...data(), media_file: path.join(dir, 'missing.mp4')}), /不存在/);
});

test('fresh preparation uploads and fills but never publishes', async () => {
  const {ctx, writes} = await prepared();
  assert.deepEqual(ctx.page.actions, ['upload', 'fill', 'paste']);
  assert.equal(ctx.draft.ready, true);
  assert.ok(writes.some(d => d.xhs.upload_started && !d.ready));
  assert.equal(ctx.draft.submission_started, undefined);
});

test('same prepared request resumes without re-uploading or overwriting', async () => {
  const {ctx, input} = await prepared();
  ctx.page.actions.length = 0;
  assert.equal((await prepareXhs(input, ctx)).state, 'ready');
  assert.deepEqual(ctx.page.actions, []);
});

test('pre-existing user draft is never adopted or cleared', async () => {
  const {ctx} = context(new FakePage({title: '用户自己的草稿', hasEditor: true}));
  assert.equal((await prepareXhs(data(), ctx)).state, 'user_editing');
  assert.equal(ctx.draft.token, undefined);
  assert.deepEqual(ctx.page.actions, []);
});

test('login wall returns a login state without uploading', async () => {
  const {ctx} = context(new FakePage({login: true, url: 'https://creator.xiaohongshu.com/login'}));
  assert.equal((await prepareXhs(data(), ctx)).state, 'login');
  assert.deepEqual(ctx.page.actions, []);
});

test('changed title, body, media, or visibility blocks publish', async () => {
  for (const change of [{title: '用户新标题'}, {text: '用户改好的正文'}, {mediaSignature: 'other-video'}, {settingsSignature: 'private'}]) {
    const {ctx, input} = await prepared();
    Object.assign(ctx.page.state, change);
    ctx.page.actions.length = 0;
    assert.equal((await publishXhs(input, ctx)).state, 'user_editing');
    assert.deepEqual(ctx.page.actions, []);
    assert.equal(ctx.draft.submission_started, undefined);
  }
});

test('a changed request cannot silently replace a prepared draft', async () => {
  const {ctx, input} = await prepared();
  ctx.page.actions.length = 0;
  assert.equal((await prepareXhs({...input, text: '不同文案'}, ctx)).state, 'user_editing');
  assert.deepEqual(ctx.page.actions, []);
});

test('lost ownership token protects even matching user content', async () => {
  const {ctx, input} = await prepared();
  ctx.page.state.token = '';
  ctx.page.actions.length = 0;
  assert.equal((await prepareXhs(input, ctx)).state, 'user_editing');
  assert.equal((await publishXhs(input, ctx)).state, 'user_editing');
  assert.deepEqual(ctx.page.actions, []);
});

test('submission marker is durably saved before the sole final click', async () => {
  const {ctx, input, writes} = await prepared();
  ctx.page.beforeClick = () => assert.equal(writes.at(-1).submission_started, true);
  ctx.page.publishSuccess = true;
  assert.equal((await publishXhs(input, ctx)).state, 'published');
  assert.equal(ctx.draft.published, true);
  assert.equal(ctx.draft.url, 'https://www.xiaohongshu.com/explore/123');
  const clicks = ctx.page.actions.filter(a => a.startsWith('click:'));
  assert.equal(clicks.length, 1);
  assert.equal((await publishXhs(input, ctx)).state, 'published');
  assert.equal(ctx.page.actions.filter(a => a.startsWith('click:')).length, 1);
});

test('ambiguous click is never automatically repeated, including prepare', async () => {
  const {ctx, input} = await prepared();
  ctx.page.clickError = true;
  assert.equal((await publishXhs(input, ctx)).state, 'uncertain');
  assert.equal((await publishXhs(input, ctx)).state, 'uncertain');
  assert.equal((await prepareXhs(input, ctx)).state, 'uncertain');
  assert.equal(ctx.page.actions.filter(a => a.startsWith('click:')).length, 1);
});

test('a normal click without positive success remains uncertain', async () => {
  const {ctx, input} = await prepared();
  assert.equal((await publishXhs(input, ctx)).state, 'uncertain');
  assert.equal(ctx.draft.published, undefined);
  assert.equal((await publishXhs(input, ctx)).state, 'uncertain');
  assert.equal(ctx.page.actions.filter(a => a.startsWith('click:')).length, 1);
});

test('failed durable write prevents the final click', async () => {
  const {ctx, input} = await prepared();
  ctx.saveDraft = async () => {throw new Error('disk full');};
  assert.equal((await publishXhs(input, ctx)).state, 'uncertain');
  assert.equal(ctx.page.actions.filter(a => a.startsWith('click:')).length, 0);
});

test('disabled publish or ongoing upload does not mark submission started', async () => {
  for (const change of [{submitEnabled: false}, {uploadBusy: true}, {coverOpen: true}, {errors: ['正文超出长度']}]) {
    const {ctx, input} = await prepared();
    Object.assign(ctx.page.state, change);
    assert.equal((await publishXhs(input, ctx)).state, 'error');
    assert.equal(ctx.draft.submission_started, undefined);
    assert.equal(ctx.page.actions.filter(a => a.startsWith('click:')).length, 0);
  }
});

test('explicit later success resolves uncertainty without a second click', async () => {
  const {ctx, input} = await prepared();
  assert.equal((await publishXhs(input, ctx)).state, 'uncertain');
  ctx.page.state.success = true;
  ctx.page.state.resultLink = 'https://www.xiaohongshu.com/explore/123';
  assert.equal((await publishXhs(input, ctx)).state, 'published');
  assert.equal(ctx.page.actions.filter(a => a.startsWith('click:')).length, 1);
});

test('adapter rejects final publish without the explicit action flag', async () => {
  const {ctx, input} = await prepared();
  ctx.page.actions.length = 0;
  assert.equal((await publishXhs({...input, confirm_publish: false}, ctx)).state, 'error');
  assert.deepEqual(ctx.page.actions, []);
  assert.equal(ctx.draft.submission_started, undefined);
});

test('an explicit retry restarts only a confirmed failed initial upload', async () => {
  const input = data();
  const page = new FakePage({token: 'owned', hasEditor: true, uploadFailed: true, errors: ['视频上传失败，请重试。']});
  const {ctx} = context(page);
  ctx.draft = {token: 'owned', ready: false, xhs: {request_hash: validateXhsInput(input).request_hash,
    upload_started: true, last_title: '', last_text: '', tags_done: 0}};
  assert.equal((await prepareXhs(input, ctx)).state, 'ready');
  assert.equal(page.actions.filter(a => a === 'upload').length, 1);
});
