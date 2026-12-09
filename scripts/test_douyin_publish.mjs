import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {prepareDouyin as prepare, publishDouyin as publish, validateDouyinInput as validate, DOUYIN_CONFIG as config} from './douyin_publish.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xpicks-douyin-test-'));
const media = path.join(dir, 'sample.mp4');
fs.writeFileSync(media, 'unit-test-only-no-browser-upload');
test.after(() => fs.rmSync(dir, {recursive: true, force: true}));
const input = () => ({title: '一张照片变成3D！', text: '一张照片变成3D！\n\n居然还能绕到背后看！',
  tags: [], media_file: media, mime: 'video/mp4', draft_key: 'topic/edition',
  original: false, ai_generated: false, confirm_publish: true});
class Page {
  constructor(extra = {}) {
    this.state = {url: config.entryUrl, isCreator: true, login: false, blocked: false, token: '',
      title: '', text: '', hasEditor: false, hasTitle: false, mediaPresent: false, mediaReady: false,
      mediaSignature: '', coverSignature: '[]', settingsSignature: 'defaults', declaration: '',
      uploadBusy: false, uploadFailed: false, coverOpen: false, hasSavedDraft: false,
      submitEnabled: true, settingsSafe: true, errors: [], uploadAvailable: true, receipt: null, ...extra};
    this.actions = [];
    this.keyboard = {
      paste: async ({text}) => {this.actions.push('paste'); this.state.text = text;if(this.afterPaste)this.afterPaste();},
      press: async key => {if (key === 'Enter') this.state.text += '\n';},
      type: async text => {this.actions.push('type'); this.state.text += text;},
    };
  }
  async evaluate(fn, arg) {
    const src = String(fn);
    if (src.includes('const shortvideoFingerprint')) return structuredClone(this.fingerprint || {available:true,media:{sha256:'video-hash',size:20},covers:[{sha256:'cover-hash',size:10}],width:720,height:1280,duration:20});
    if (src.includes('const shortvideoState')) return structuredClone(this.state);
    if (src.includes("document.documentElement.setAttribute('data-xpicks-'")) {this.state.token = arg.token; return;}
    if (src.includes('const stale = new WeakSet')) {
      this.actions.push('arm');
      this.state.receipt = {key: arg.key, success: false, observed_at: 0, url: ''};
      return true;
    }
    if (src.includes('nodes.length !== 1')) return true;
    if (src.includes('不同时发布')) return true;
    throw new Error('Unexpected mock evaluation: ' + src.slice(0,100));
  }
  async goto(url) {this.actions.push('goto'); this.state.url = url; this.state.isCreator = true;}
  async waitForSelector() {}
  async waitForFunction() {}
  async focus() {}
  async fill(_, value) {this.actions.push('fill'); this.state.title = value;if(this.afterFill)this.afterFill();}
  async setInputFiles() {
    this.actions.push('upload');
    this.state = {...this.state, hasEditor: true, hasTitle: !!config.selectors.title,
      mediaPresent: true, mediaReady: !this.uploadError, uploadFailed: !!this.uploadError,
      mediaSignature: this.uploadError ? '' : 'native:video-1',
      errors: this.uploadError ? ['视频上传失败'] : []};
  }
  async click(selector) {
    this.actions.push('click:' + selector);
    if (selector.includes('resume-draft')) {Object.assign(this.state,this.restored || {});this.state.hasSavedDraft=false;return;}
    if (this.beforeClick) this.beforeClick();
    if (this.clickError) throw new Error('connection lost after dispatch');
    if (this.publishSuccess) {
      this.state.receipt = {...this.state.receipt, success: true, observed_at: Date.now(),
        url: config.resultHosts[0] === 'www.douyin.com' ? 'https://www.douyin.com/video/123' : 'https://www.kuaishou.com/short-video/abc123'};
    }
  }
}
function context(page = new Page()) {
  const writes = [];
  const ctx = {page, draft: {}, saveDraft: async () => {writes.push(structuredClone(ctx.draft));}};
  return {ctx, writes};
}
async function prepared() {
  const bundle = context(), data = input();
  assert.equal((await prepare(data, bundle.ctx)).state, 'ready');
  return {...bundle, data};
}
const clicks = page => page.actions.filter(x => x.startsWith('click:')).length;

test('invalid length, type, file and originality fail before touching browser', async () => {
  for (const data of [{...input(), title: '字'.repeat(31)}, {...input(), text: '字'.repeat(config.textLimit + 1)},
    {...input(), mime: 'image/png'}, {...input(), original: true}, {...input(), media_file: path.join(dir, 'missing.mp4')}]) {
    const {ctx} = context(); assert.equal((await prepare(data, ctx)).state, 'error'); assert.deepEqual(ctx.page.actions, []);
  }
  assert.throws(() => validate({...input(), tags: ['a','b','c','d','e','f']}));
});
test('caption budget includes title once and all hashtags', () => {
  const data = input(), v = validate({...data, tags: ['游戏开发']});
  assert.equal(v.fullText.match(new RegExp(data.title, 'g')).length, 1);
  assert.ok(v.fullText.endsWith('#游戏开发'));
  const short = validate({...data, text: '正文'});
  assert.equal(short.text, config.key === 'kuaishou' ? data.title + '\n\n正文' : '正文');
});
test('preparation uploads once and fills without a final click', async () => {
  const {ctx, writes} = await prepared();
  assert.equal(ctx.page.actions.filter(x => x === 'upload').length, 1);
  assert.equal(ctx.page.actions.filter(x => x === 'paste').length, 1);
  assert.equal(clicks(ctx.page), 0); assert.equal(ctx.draft.submission_started, undefined);
  assert.ok(writes.some(d => d[config.key].upload_started && !d.ready));
});
test('identical prepared request resumes without mutations', async () => {
  const {ctx, data} = await prepared(); ctx.page.actions.length = 0;
  assert.equal((await prepare(data, ctx)).state, 'ready'); assert.deepEqual(ctx.page.actions, []);
});
test('pre-existing content, an empty editor, and native saved drafts are protected', async () => {
  for (const extra of [{title:'别人写的'}, {text:'用户草稿'}, {hasEditor:true}, {hasSavedDraft:true}, {mediaPresent:true}]) {
    const {ctx} = context(new Page(extra));
    assert.equal((await prepare(input(), ctx)).state, 'user_editing');
    assert.equal(ctx.draft.token, undefined); assert.deepEqual(ctx.page.actions, []);
  }
});
test('login and native verification stop before any mutation', async () => {
  for (const [extra, expected] of [[{login:true}, 'login'], [{blocked:true}, 'user_editing']]) {
    const {ctx} = context(new Page(extra));
    assert.equal((await prepare(input(), ctx)).state, expected); assert.deepEqual(ctx.page.actions, []);
  }
});
test('title, empty body, media removal, cover and settings edits prevent preparation and publishing', async () => {
  const changes = [{text:''}, {text:'用户修改了正文'}, {mediaSignature:''}, {coverSignature:'[]changed'}, {settingsSignature:'private'}];
  if (config.selectors.title) changes.push({title:''}, {title:'用户标题'});
  for (const change of changes) {
    const {ctx,data} = await prepared(); Object.assign(ctx.page.state,change); ctx.page.actions.length=0;
    assert.equal((await prepare(data,ctx)).state,'user_editing');
    assert.equal((await publish(data,ctx)).state,'user_editing');
    assert.deepEqual(ctx.page.actions,[]); assert.equal(ctx.draft.submission_started,undefined);
  }
});
test('lost ownership protects even an entirely emptied editor', async () => {
  const {ctx,data}=await prepared();
  Object.assign(ctx.page.state,{token:'',title:'',text:'',mediaSignature:'',mediaPresent:false}); ctx.page.actions.length=0;
  assert.equal((await prepare(data,ctx)).state,'user_editing'); assert.equal((await publish(data,ctx)).state,'user_editing');
  assert.deepEqual(ctx.page.actions,[]);
});
test('changed request cannot silently replace a prepared draft', async () => {
  const {ctx,data}=await prepared(); ctx.page.actions.length=0;
  assert.equal((await prepare({...data,text:'不同文案'},ctx)).state,'user_editing'); assert.deepEqual(ctx.page.actions,[]);
});
test('upload failure is retained and a retry does not upload a second time', async () => {
  const page=new Page();page.uploadError=true; const {ctx}=context(page),data=input();
  assert.equal((await prepare(data,ctx)).state,'error');
  assert.equal((await prepare(data,ctx)).state,'error');
  assert.equal(page.actions.filter(x=>x==='upload').length,1);
});
test('interrupted native edits are not blindly replayed', async () => {
  const {ctx,data}=await prepared();ctx.draft.ready=false;ctx.draft[config.key].operation_pending='cover';
  ctx.page.actions.length=0;assert.equal((await prepare(data,ctx)).state,'user_editing');assert.deepEqual(ctx.page.actions,[]);
});
test('explicit publish flag is required', async () => {
  const {ctx,data}=await prepared();ctx.page.actions.length=0;
  assert.equal((await publish({...data,confirm_publish:false},ctx)).state,'error');assert.deepEqual(ctx.page.actions,[]);
});
test('submission lock is durable before the only final click and success is idempotent', async () => {
  const {ctx,data,writes}=await prepared();
  ctx.page.beforeClick=()=>{assert.equal(writes.at(-1).submission_started,true);assert.ok(writes.at(-1).submission_receipt_key);};
  ctx.page.publishSuccess=true;
  assert.equal((await publish(data,ctx)).state,'published');assert.equal(ctx.draft.published,true);assert.equal(clicks(ctx.page),1);
  assert.equal((await publish(data,ctx)).state,'published');assert.equal((await prepare(data,ctx)).state,'published');assert.equal(clicks(ctx.page),1);
});
test('a pre-existing success label cannot be treated as this submission receipt', async () => {
  const {ctx,data}=await prepared();ctx.page.state.receipt={key:'old',success:true,observed_at:Date.now(),url:config.reviewUrl};
  assert.equal((await publish(data,ctx)).state,'uncertain');assert.equal(ctx.draft.published,undefined);assert.equal(clicks(ctx.page),1);
});
test('a lost click receipt never triggers a second click', async () => {
  const {ctx,data}=await prepared();ctx.page.clickError=true;
  assert.equal((await publish(data,ctx)).state,'uncertain');assert.equal((await publish(data,ctx)).state,'uncertain');
  assert.equal((await prepare(data,ctx)).state,'uncertain');assert.equal(clicks(ctx.page),1);
});
test('missing or wrong fresh receipt remains uncertain; correct late receipt resolves once', async () => {
  const {ctx,data}=await prepared();
  assert.equal((await publish(data,ctx)).state,'uncertain'); const key=ctx.draft.submission_receipt_key;
  ctx.page.state.receipt={key:'other',success:true,observed_at:Date.now(),url:config.reviewUrl};
  assert.equal((await publish(data,ctx)).state,'uncertain');
  ctx.page.state.receipt={key,success:true,observed_at:1,url:config.reviewUrl};
  assert.equal((await publish(data,ctx)).state,'uncertain');
  ctx.page.state.receipt={key,success:true,observed_at:Date.now(),url:config.reviewUrl};
  assert.equal((await publish(data,ctx)).state,'published'); assert.equal(clicks(ctx.page),1);
});
test('both throwing and false persistence prevent the final click', async () => {
  for(const fail of [async()=>{throw new Error('disk full');},async()=>false]){
    const {ctx,data}=await prepared();ctx.saveDraft=fail;
    assert.equal((await publish(data,ctx)).state,'uncertain');assert.equal(clicks(ctx.page),0);
    assert.equal((await publish(data,ctx)).state,'uncertain');assert.equal(clicks(ctx.page),0);
  }
});
test('user edits during durable write stop before clicking', async () => {
  const {ctx,data}=await prepared();ctx.saveDraft=async()=>{if(ctx.draft.submission_started)ctx.page.state.text='用户刚改了';};
  assert.equal((await publish(data,ctx)).state,'uncertain');assert.equal(clicks(ctx.page),0);
});
test('upload, modal, validation error and disabled submit are not publishable', async () => {
  for(const extra of [{uploadBusy:true},{coverOpen:true},{errors:['正文超出长度']},{submitEnabled:false}]){
    const {ctx,data}=await prepared();Object.assign(ctx.page.state,extra);
    assert.equal((await publish(data,ctx)).state,'error');assert.equal(ctx.draft.submission_started,undefined);assert.equal(clicks(ctx.page),0);
  }
});

test('caller-preallocated runner token is accepted only on an empty upload page', async () => {
  const {ctx} = context(); ctx.draft = {target: config.key, token: 'runner-preallocated-token', ready: false};
  assert.equal((await prepare(input(), ctx)).state, 'ready');
  assert.equal(ctx.draft.token, 'runner-preallocated-token');
  assert.equal(ctx.page.state.token, 'runner-preallocated-token');
  const saved = context(new Page({hasSavedDraft:true}));
  saved.ctx.draft = {target:config.key,token:'new-runner-token',ready:false};
  assert.equal((await prepare(input(),saved.ctx)).state,'user_editing');
  assert.deepEqual(saved.ctx.page.actions,[]);
});

test('remembered private or scheduled settings require review', async () => {
  const {ctx}=context(new Page({settingsSafe:false}));
  assert.equal((await prepare(input(),ctx)).state,'user_editing');
  assert.equal(ctx.draft.ready,false);assert.equal(clicks(ctx.page),0);
});
test('browser permission gate is preserved for a human', async () => {
  const {ctx}=context();ctx.page.setInputFiles=async()=>{throw new Error('browser permission prompt requires user');};
  assert.equal((await prepare(input(),ctx)).state,'user_editing');assert.equal(clicks(ctx.page),0);
});

test('exact known native draft resumes across Space without re-uploading or changing copy', async () => {
  const old=await prepared();const previous=structuredClone(old.ctx.draft);
  const page=new Page({hasSavedDraft:true});page.restored={...structuredClone(old.ctx.page.state),token:''};
  const {ctx}=context(page);ctx.draft={target:'fresh-tab',token:'new-token',ready:false,resumeDraft:previous};ctx.resumeDraft=previous;
  assert.equal((await prepare(old.data,ctx)).state,'ready');
  assert.equal(ctx.draft.token,'new-token');assert.equal(ctx.draft.resumeDraft,undefined);
  assert.deepEqual(page.actions,['click:[data-xpicks-resume-draft="true"]']);
});
test('resume refuses changed text, settings, bytes, missing fingerprint and unknown native drafts', async () => {
  for(const change of ['body','settings','bytes','missing','unowned']){
    const old=await prepared();const previous=structuredClone(old.ctx.draft);
    const page=new Page({hasSavedDraft:true});page.restored={...structuredClone(old.ctx.page.state),token:''};
    if(change==='body')page.restored.text='用户修改';
    if(change==='settings')page.restored.settingsSignature='private';
    if(change==='bytes')page.fingerprint={available:true,media:{sha256:'different'}};
    if(change==='missing')previous[config.key].resume_fingerprint={available:false};
    const {ctx}=context(page);ctx.draft={token:'new-token',ready:false};if(change!=='unowned')ctx.resumeDraft=previous;
    assert.equal((await prepare(old.data,ctx)).state,'user_editing');
    assert.equal(page.actions.some(x=>x==='upload'||x==='paste'||x==='fill'),false);
    assert.equal(ctx.draft.ready,false);
  }
});

test('a different native video object or either cover object cannot be resumed', async () => {
  for(const changedPart of ['video','vertical','horizontal']){
    const old=await prepared();const previous=structuredClone(old.ctx.draft);
    const identity={available:true,method:'native_objects',platform:'douyin',media:{host:'video-cn.douyin.com',path:'/tos-cn-v-bucket/unique-video-object'},covers:[{host:'p0-creator-media-private.douyin.com',path:'/tos-cn-i-bucket/vertical-object'},{host:'p0-creator-media-private.douyin.com',path:'/tos-cn-i-bucket/horizontal-object'}]};
    previous.douyin.resume_fingerprint=structuredClone(identity);
    const page=new Page({hasSavedDraft:true});page.restored={...structuredClone(old.ctx.page.state),token:''};
    page.fingerprint=structuredClone(identity);
    if(changedPart==='video')page.fingerprint.media.path+='_other';
    else page.fingerprint.covers[changedPart==='vertical'?0:1].path+='_other';
    const {ctx}=context(page);ctx.draft={token:'fresh-token',ready:false};ctx.resumeDraft=previous;
    assert.equal((await prepare(old.data,ctx)).state,'user_editing');
    assert.equal(page.actions.some(x=>x==='upload'||x==='paste'||x==='fill'),false);
    assert.equal(ctx.draft.ready,false);
  }
});

test('concurrent changes to unrelated form fields are never absorbed into a checkpoint', async () => {
  const {ctx}=context();ctx.page.afterPaste=()=>{ctx.page.state.settingsSignature='user-changed-privacy';};
  assert.equal((await prepare(input(),ctx)).state,'user_editing');
  assert.equal(ctx.draft.ready,false);
  assert.notEqual(ctx.draft[config.key].settings_signature,'user-changed-privacy');
  if(config.selectors.title){
    const other=context();other.ctx.page.afterFill=()=>{other.ctx.page.state.text='user text';};
    assert.equal((await prepare(input(),other.ctx)).state,'user_editing');
    assert.equal(other.ctx.page.actions.includes('paste'),false);
  }
});
