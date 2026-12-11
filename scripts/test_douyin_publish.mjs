import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import {compactCoverSignature,videoAdapter,shortvideoDOM,inspectVideo} from './shortvideo_common.mjs';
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
      insertText:async(text) => {this.actions.push('paste'); this.state.text = text;if(this.afterPaste)this.afterPaste();},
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
  async waitForFunction(fn,arg) {if(this.onWait)await this.onWait(arg,fn);}
  async focus() {}
  async fill(_, value) {this.actions.push('fill'); this.state.title = value;if(this.afterFill)this.afterFill();}
  async setInputFiles() {
    this.actions.push('upload');
    this.state = {...this.state, hasEditor: true, hasTitle: !!config.selectors.title,
      mediaPresent: true, mediaReady: !this.uploadError, initialMediaReady: !this.uploadError, uploadFailed: !!this.uploadError,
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
test('a completed Douyin click publishes without waiting for a receipt or navigating to management', async () => {
  assert.equal(config.successOnClick,true);
  for(const oldReceipt of [null,{key:'old',success:true,observed_at:Date.now(),url:config.reviewUrl}]) {
    const {ctx,data,writes}=await prepared();
    ctx.page.state.receipt=oldReceipt;
    ctx.page.actions.length=0;
    let receiptWaits=0;
    ctx.page.onWait=(_,fn)=>{if(String(fn).includes('__xpicksShortvideoReceipt'))receiptWaits++;};
    const outcome=await publish(data,ctx);
    assert.equal(outcome.state,'published');assert.match(outcome.message,/已点击发布/);
    assert.equal(ctx.draft.ready,false);assert.equal(writes.at(-1).published,true);
    assert.equal(new Date(ctx.draft.submission_clicked_at).toISOString(),ctx.draft.published_at);
    assert.equal(writes.at(-1).submission_clicked_at,ctx.draft.published_at);
    assert.equal(receiptWaits,0);assert.equal(ctx.page.actions.includes('goto'),false);
    assert.equal((await publish(data,ctx)).state,'published');
    assert.equal((await prepare(data,ctx)).state,'published');assert.equal(clicks(ctx.page),1);
  }
});
test('a rejected submission or an intervening prompt cannot count as published',async()=>{
  for(const patch of [{errors:['发布失败']},{login:true},{blocked:true},{submitConfirmation:'blocked'}]){
    const {ctx,data,writes}=await prepared();
    ctx.page.beforeClick=()=>Object.assign(ctx.page.state,patch);
    const outcome=await publish(data,ctx);
    assert.ok(['error','login','user_editing'].includes(outcome.state),outcome.message);
    assert.equal(clicks(ctx.page),1);assert.equal(ctx.draft.submission_clicked_at,undefined);
    assert.equal(ctx.draft.published,undefined);assert.equal(writes.at(-1).submission_started,undefined);
  }
});
test('a final checkpoint failure keeps the click successful and the prior submission lock intact',async()=>{
  for(const fail of [async()=>false,async()=>{throw new Error('disk full');}]) {
    const {ctx,data,writes}=await prepared(),save=ctx.saveDraft;
    ctx.saveDraft=()=>ctx.draft.published?fail():save();
    const outcome=await publish(data,ctx);
    assert.equal(outcome.state,'published');assert.equal(ctx.draft.published,true);
    assert.equal(writes.at(-1).submission_started,true);
    assert.equal((await publish(data,ctx)).state,'published');assert.equal(clicks(ctx.page),1);
  }
});
test('one exact confirmation of the same Douyin draft is allowed, never an unrelated edited draft',async()=>{
  for(const mode of ['accepted','edited','rejected','interrupted']) {
    const {ctx,data}=await prepared(),page=ctx.page;
    let actions=0;
    page.beforeClick=()=>{
      actions++;
      assert.equal(ctx.draft.submission_clicked_at,undefined);
      if(actions===1) {
        page.state.submitConfirmation='确认发布';
        if(mode==='edited')page.state.title='刚修改的标题';
      } else {
        if(mode==='interrupted')throw new Error('connection lost after dispatch');
        page.state.submitConfirmation='';
        if(mode==='rejected')page.state.errors=['发布失败'];
      }
    };
    const outcome=await publish(data,ctx);
    assert.equal(actions,mode==='edited'?1:2,mode+': '+outcome.message);
    assert.equal(outcome.state,({accepted:'published',edited:'user_editing',rejected:'error',interrupted:'uncertain'})[mode],mode);
    assert.equal(!!ctx.draft.submission_clicked_at,mode==='accepted');
    if(mode==='interrupted'||mode==='accepted'){
      await publish(data,ctx);assert.equal(actions,2);
    }
  }
});
test('a lost click receipt never triggers a second click', async () => {
  const {ctx,data}=await prepared();ctx.page.clickError=true;
  assert.equal((await publish(data,ctx)).state,'uncertain');assert.equal((await publish(data,ctx)).state,'uncertain');
  assert.equal((await prepare(data,ctx)).state,'uncertain');assert.equal(clicks(ctx.page),1);
});
test('an interrupted click retains the lock until an exact late receipt can confirm it', async () => {
  const {ctx,data}=await prepared();ctx.page.clickError=true;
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
test('user edits during durable write stop without retaining an unattempted submit lock', async () => {
  const {ctx,data}=await prepared();ctx.saveDraft=async()=>{if(ctx.draft.submission_started)ctx.page.state.text='用户刚改了';};
  assert.equal((await publish(data,ctx)).state,'user_editing');assert.equal(clicks(ctx.page),0);
  assert.equal(ctx.draft.submission_started,undefined);
  assert.equal(ctx.page.state.text,'用户刚改了');
  assert.equal((await publish(data,ctx)).state,'user_editing');assert.equal(clicks(ctx.page),0);
});

test('a transient lock save failure can retry after durable rollback without duplicating uploads', async () => {
  for (const failure of ['throw','false']) {
    const {ctx,data,writes}=await prepared(), save=ctx.saveDraft;
    let first=true;
    ctx.saveDraft=async()=>{await save();if(first){first=false;if(failure==='throw')throw new Error('temporary disk failure');return false;}};
    assert.equal((await publish(data,ctx)).state,'error');
    assert.equal(clicks(ctx.page),0);assert.equal(ctx.draft.submission_started,undefined);
    assert.equal(writes.at(-1).submission_started,undefined);
    ctx.page.publishSuccess=true;
    assert.equal((await publish(data,ctx)).state,'published');assert.equal(clicks(ctx.page),1);
    assert.equal(ctx.page.actions.filter(a=>a==='upload').length,1);
  }
});

test('a final readiness change keeps the draft retryable and never clicks a disabled button', async () => {
  for (const change of [{submitEnabled:false},{mediaReady:false},{uploadBusy:true},{coverOpen:true},{errors:['暂时处理中']}]) {
    const {ctx,data,writes}=await prepared(), save=ctx.saveDraft, before=structuredClone(ctx.page.state);
    let once=true;
    ctx.saveDraft=async()=>{await save();if(once&&ctx.draft.submission_started){once=false;Object.assign(ctx.page.state,change);}};
    assert.equal((await publish(data,ctx)).state,'error');assert.equal(clicks(ctx.page),0);
    assert.equal(writes.at(-1).submission_started,undefined);
    Object.assign(ctx.page.state,before);ctx.page.publishSuccess=true;
    assert.equal((await publish(data,ctx)).state,'published');assert.equal(clicks(ctx.page),1);
  }
});

test('a final observation failure before click is recoverable after its lock is cleared on disk', async () => {
  const {ctx,data,writes}=await prepared(), save=ctx.saveDraft, evaluate=ctx.page.evaluate.bind(ctx.page);
  let fail=false, once=true;
  ctx.saveDraft=async()=>{await save();if(once&&ctx.draft.submission_started){once=false;fail=true;}};
  ctx.page.evaluate=async(fn,arg)=>{if(fail&&String(fn).includes('const shortvideoState')){fail=false;throw new Error('temporary page observation failure');}return evaluate(fn,arg);};
  assert.equal((await publish(data,ctx)).state,'error');assert.equal(clicks(ctx.page),0);
  assert.equal(writes.at(-1).submission_started,undefined);
  ctx.page.publishSuccess=true;
  assert.equal((await publish(data,ctx)).state,'published');assert.equal(clicks(ctx.page),1);
});

test('a fresh success arriving before our click is confirmed without clearing its submission evidence', async () => {
  const {ctx,data,writes}=await prepared(), save=ctx.saveDraft;
  ctx.saveDraft=async()=>{await save();if(ctx.draft.submission_started)ctx.page.state.receipt={key:ctx.draft.submission_receipt_key,success:true,observed_at:Date.now(),url:config.reviewUrl};};
  assert.equal((await publish(data,ctx)).state,'published');assert.equal(clicks(ctx.page),0);
  assert.equal(ctx.draft.submission_started,true);assert.equal(writes.at(-1).published,true);
  assert.equal((await publish(data,ctx)).state,'published');assert.equal(clicks(ctx.page),0);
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

test('native async paste is observed before strict verification without a second paste', async () => {
  const {ctx}=context();
  let deferred='';
  ctx.page.keyboard.insertText=async(text)=>{ctx.page.actions.push('paste');deferred=text;};
  ctx.page.onWait=async args=>{
    if(args?.waitFor?.kind==='field'&&args.waitFor.field==='text') {
      assert.equal(ctx.draft[config.key].operation_pending,'body');
      assert.equal(ctx.draft[config.key].operation_expected,deferred);
      ctx.page.state.text=deferred;
    }
  };
  assert.equal((await prepare(input(),ctx)).state,'ready');
  assert.equal(ctx.page.actions.filter(x=>x==='paste').length,1);
  assert.equal(ctx.page.state.text,validate(input()).text);
  assert.equal(ctx.draft[config.key].operation_pending,'');
});

test('native async hashtags are observed once and keep their own persisted index', async () => {
  const {ctx}=context();const data={...input(),tags:['游戏开发','AI']};
  let pending='';
  ctx.page.keyboard.type=async text=>{ctx.page.actions.push('type');pending=text;};
  ctx.page.onWait=async args=>{
    if(args?.waitFor?.kind==='tag') {
      assert.equal(ctx.draft[config.key].operation_index,ctx.draft[config.key].tags_done);
      ctx.page.state.text=ctx.draft[config.key].last_text+'\n\n'+pending;
    }
  };
  assert.equal((await prepare(data,ctx)).state,'ready');
  assert.equal(ctx.page.actions.filter(x=>x==='type').length,2);
  assert.equal(ctx.draft[config.key].tags_done,2);
  assert.equal(ctx.page.state.text.match(/#游戏开发/g).length,1);
  assert.equal(ctx.page.state.text.match(/#AI/g).length,1);
});

test('an exact completed pending body is checkpointed on retry without appending it again', async () => {
  const {ctx,data,writes}=await prepared();const record=ctx.draft[config.key];
  ctx.draft.ready=false;record.body_done=false;record.last_text='';
  record.operation_pending='body';record.operation_expected=validate(data).text;
  ctx.page.actions.length=0;
  assert.equal((await prepare(data,ctx)).state,'ready');
  assert.deepEqual(ctx.page.actions,[]);
  assert.equal(record.body_done,true);assert.equal(record.operation_pending,'');
  assert.equal(writes.at(-1)[config.key].last_text,validate(data).text);
});

test('an exact completed pending hashtag is adopted once without sending duplicate tag keystrokes', async () => {
  const {ctx}=context();const data={...input(),tags:['游戏开发','AI']};
  assert.equal((await prepare(data,ctx)).state,'ready');
  const record=ctx.draft[config.key];ctx.draft.ready=false;
  const finalText=ctx.page.state.text;
  record.tags_done=1;record.last_text=finalText.slice(0,finalText.lastIndexOf('#AI')).trim();
  record.operation_pending='tag';record.operation_expected='#AI';record.operation_index=1;
  ctx.page.actions.length=0;
  assert.equal((await prepare(data,ctx)).state,'ready');
  assert.deepEqual(ctx.page.actions,[]);assert.equal(record.tags_done,2);
  assert.equal(ctx.page.state.text,finalText);
});

test('pending body reconciliation refuses any unrelated change and incomplete user text', async () => {
  for(const extra of [{text:'未完成或用户修改的正文'},{token:'someone-else'},
    {mediaSignature:'different-media'},{coverSignature:'["blob:other-cover"]'},{settingsSignature:'private'}]) {
    const {ctx,data}=await prepared();const record=ctx.draft[config.key];
    ctx.draft.ready=false;record.body_done=false;record.last_text='';
    record.operation_pending='body';record.operation_expected=validate(data).text;
    Object.assign(ctx.page.state,extra);ctx.page.actions.length=0;
    assert.equal((await prepare(data,ctx)).state,'user_editing');
    assert.deepEqual(ctx.page.actions,[]);assert.equal(record.operation_pending,'body');
  }
});

test('default cover initialization settles before the approved cover and any text mutation', async () => {
  const {ctx}=context();const order=[];
  const originalUpload=ctx.page.setInputFiles.bind(ctx.page);
  ctx.page.setInputFiles=async (...args)=>{
    await originalUpload(...args);ctx.page.state.initialMediaReady=false;
    ctx.page.state.coverSignature='["data:sha256:initial-frame"]';
  };
  ctx.page.onWait=async args=>{
    if(args?.waitFor?.kind==='initialMedia') {
      order.push('initial-cover');ctx.page.state.initialMediaReady=true;
      ctx.page.state.coverSignature='["blob:native-cover"]';
    }
  };
  const adapter=videoAdapter(config,{cover:async (_,context)=>{
    order.push('approved-cover');
    assert.equal(context.page.state.text,'');assert.equal(context.page.state.title,'');
    context.page.state.coverSignature='["blob:approved-cover"]';
  }});
  ctx.page.afterPaste=()=>{order.push('body');assert.equal(ctx.page.state.coverSignature,'["blob:approved-cover"]');};
  assert.equal((await adapter.prepare(input(),ctx)).state,'ready');
  assert.deepEqual(order,['initial-cover','approved-cover','body']);
});

test('a cover still initializing retains upload progress and no text is written until retry', async () => {
  const {ctx}=context();const originalUpload=ctx.page.setInputFiles.bind(ctx.page);
  ctx.page.setInputFiles=async (...args)=>{await originalUpload(...args);ctx.page.state.initialMediaReady=false;};
  assert.equal((await prepare(input(),ctx)).state,'error');
  assert.equal(ctx.page.actions.includes('paste'),false);
  ctx.page.state.initialMediaReady=true;
  assert.equal((await prepare(input(),ctx)).state,'ready');
  assert.equal(ctx.page.actions.filter(x=>x==='upload').length,1);
});

test('default-cover tolerance never accepts a later cover replacement during the body write', async () => {
  const {ctx}=context();
  ctx.page.afterPaste=()=>{ctx.page.state.coverSignature='["blob:user-cover"]';};
  assert.equal((await prepare(input(),ctx)).state,'user_editing');
  assert.equal(ctx.draft[config.key].operation_pending,'body');
  assert.equal(ctx.draft[config.key].body_done,undefined);
  assert.notEqual(ctx.draft[config.key].cover_signature,ctx.page.state.coverSignature);
});

test('legacy data cover signatures migrate only for exact equivalent bytes', async () => {
  const old='data:image/png;base64,AAABBB';
  const expected=JSON.stringify(['data:sha256:'+crypto.createHash('sha256').update(old).digest('hex')]);
  assert.equal(compactCoverSignature(JSON.stringify([old])),expected);
  assert.equal(compactCoverSignature(JSON.stringify(['null'+old.slice(5)])),expected);
  assert.notEqual(compactCoverSignature(JSON.stringify(['data:image/png;base64,AAABBC'])),expected);
  const {ctx,data}=await prepared();
  ctx.draft[config.key].cover_signature=JSON.stringify(['null'+old.slice(5)]);
  ctx.page.state.coverSignature=expected;ctx.page.actions.length=0;
  assert.equal((await prepare(data,ctx)).state,'ready');
  assert.deepEqual(ctx.page.actions,[]);
  ctx.page.state.coverSignature='["blob:a-new-cover"]';
  assert.equal((await prepare(data,ctx)).state,'user_editing');
  assert.deepEqual(ctx.page.actions,[]);
});

test('native async title is observed and a completed pending title is not filled twice', async () => {
  const {ctx}=context();let deferred='';
  ctx.page.fill=async (_,value)=>{ctx.page.actions.push('fill');deferred=value;};
  ctx.page.onWait=async args=>{
    if(args?.waitFor?.kind==='field'&&args.waitFor.field==='title')ctx.page.state.title=deferred;
  };
  const data=input();
  assert.equal((await prepare(data,ctx)).state,'ready');
  const record=ctx.draft[config.key];ctx.draft.ready=false;record.title_done=false;
  record.last_title='';record.operation_pending='title';record.operation_expected=data.title;
  ctx.page.actions.length=0;
  assert.equal((await prepare(data,ctx)).state,'ready');
  assert.deepEqual(ctx.page.actions,[]);assert.equal(record.title_done,true);
});

test('a native cover that never stabilizes cannot pass just because its last image loaded', async () => {
  const {ctx}=context();ctx.page.onWait=async args=>{
    if(args?.waitFor?.kind==='initialMedia')throw new Error('Timed out waiting for stable cover');
  };
  assert.equal((await prepare(input(),ctx)).state,'error');
  assert.equal(ctx.page.actions.includes('paste'),false);
  assert.equal(ctx.draft[config.key].media_ready,undefined);
});

test('explicit completed-paste clipboard warning is reconciled in the same attempt without another paste', async () => {
  const {ctx}=context();let deferred='';
  ctx.page.keyboard.insertText=async(text)=>{
    ctx.page.actions.push('paste');deferred=text;
    throw new Error('The paste completed, but ego-browser could not restore the clipboard. Do not retry the paste.');
  };
  ctx.page.onWait=async args=>{
    if(args?.waitFor?.kind==='field'&&args.waitFor.field==='text')ctx.page.state.text=deferred;
  };
  assert.equal((await prepare(input(),ctx)).state,'ready');
  assert.equal(ctx.page.actions.filter(x=>x==='paste').length,1);
  assert.equal(ctx.draft[config.key].body_done,true);
  assert.equal(ctx.draft[config.key].operation_pending,'');
});

test('completed-paste warning still preserves any unrelated user edit instead of accepting it', async () => {
  for(const edit of [{settingsSignature:'private'},{coverSignature:'["blob:user-cover"]'},{text:'different text'}]) {
    const {ctx}=context();
    ctx.page.keyboard.insertText=async(text)=>{
      ctx.page.actions.push('paste');ctx.page.state.text=text;Object.assign(ctx.page.state,edit);
      throw new Error('The paste completed, but ego-browser could not restore the clipboard. Do not retry the paste.');
    };
    assert.equal((await prepare(input(),ctx)).state,'user_editing');
    assert.equal(ctx.page.actions.filter(x=>x==='paste').length,1);
    assert.equal(ctx.draft[config.key].operation_pending,'body');
    assert.equal(ctx.draft[config.key].body_done,undefined);
  }
});

test('an unknown paste error is not inferred to be a successful paste', async () => {
  const {ctx}=context();
  ctx.page.keyboard.insertText=async(text)=>{
    ctx.page.actions.push('paste');ctx.page.state.text=text;
    throw new Error('Clipboard service unavailable');
  };
  const outcome=await prepare(input(),ctx);
  assert.equal(outcome.state,'user_editing');
  assert.equal(outcome.message,'Clipboard service unavailable');
  assert.equal(ctx.page.actions.filter(x=>x==='paste').length,1);
  assert.equal(ctx.draft[config.key].operation_pending,'body');
  assert.equal(ctx.draft[config.key].body_done,undefined);
});

test('a prepared draft without a restorable fingerprint keeps its editor available but can still publish directly', async () => {
  const {ctx}=context();ctx.page.fingerprint={available:false};
  const data=input();const outcome=await prepare(data,ctx);
  assert.equal(outcome.state,'ready');assert.equal(outcome.keep_draft_workspace,true);
  assert.match(outcome.message,/编辑页已保留/);assert.equal(ctx.draft.ready,true);
  ctx.page.publishSuccess=true;
  assert.equal((await publish(data,ctx)).state,'published');
  assert.equal(clicks(ctx.page),1);
});

for (const phase of ['click', 'locked receipt read']) {
  test('native control interruption during ' + phase + ' preserves the submit lock and blocks the workspace', async () => {
    const {ctx,data} = await prepared();
    const failure = new Error('Browser permission prompt requires user action.');
    if (phase === 'click') ctx.page.beforeClick = () => { throw failure; };
    if (phase === 'locked receipt read') {
      ctx.page.clickError=true;
      assert.equal((await publish(data,ctx)).state,'uncertain');
      const evaluate = ctx.page.evaluate.bind(ctx.page);
      ctx.page.evaluate = async (fn,arg) => {
        if (String(fn).includes('const shortvideoState')) throw failure;
        return evaluate(fn,arg);
      };
    }
    const outcome = await publish(data,ctx);
    assert.equal(outcome.state,'uncertain');
    assert.equal(outcome.workspace_blocked,true);
    assert.equal(outcome.control_required,true);
    assert.equal(ctx.draft.submission_started,true);
    assert.equal(ctx.draft.published,undefined);
    assert.equal(clicks(ctx.page),1);
    assert.equal((await publish(data,ctx)).state,'uncertain');
    assert.equal(clicks(ctx.page),1,'a retry only inspects the receipt, never clicks again');
  });
}
test('a native interruption during media initialization is not swallowed as a timeout',async()=>{
  const {ctx}=context();
  ctx.page.onWait=(arg)=>{if(arg?.waitFor?.kind==='initialMedia')throw new Error('EGO_USER_CONTROL: control lost');};
  const outcome=await prepare(input(),ctx);
  assert.equal(outcome.state,'user_editing');
  assert.equal(outcome.workspace_blocked,true);
  assert.equal(outcome.control_required,true);
  assert.equal(ctx.page.actions.includes('paste'),false);
  assert.equal(ctx.draft.submission_started,undefined);
});
test('platform verification and ordinary submit errors do not block independent platforms',async()=>{
  for(const message of ['安全验证需要完成','connection lost after dispatch','media upload permission denied']) {
    const {ctx,data}=await prepared();ctx.page.beforeClick=()=>{throw new Error(message);};
    const outcome=await publish(data,ctx);
    assert.equal(outcome.state,'uncertain');
    assert.equal(outcome.workspace_blocked,undefined);
    assert.equal(outcome.control_required,undefined);
    assert.equal(ctx.draft.submission_started,true);
    assert.equal(clicks(ctx.page),1);
  }
});

test('native title completion ignores only empty unnamed transient fields, not a changed setting',async()=>{
 const {ctx}=context();
 const p=ctx.page;
 const baseline=JSON.stringify(['', [['radio','public',true,'公开']], [['设置','原值']], []]);
 p.state.settingsSignature=baseline;
 p.afterFill=()=>{p.state.settingsSignature=JSON.stringify(['',[['radio','public',true,'公开']],[['',''],['设置','原值']],[]]);};
 const result=await prepare(input(),ctx);
 assert.equal(result.state,'ready',result.message);
 assert.equal(p.actions.filter(a=>a==='fill').length,1);
 const other=context();
 other.ctx.page.state.settingsSignature=baseline;
 other.ctx.page.afterFill=()=>{other.ctx.page.state.settingsSignature=JSON.stringify(['',[['radio','public',true,'公开']],[['设置','用户改动']],[]]);};
 assert.equal((await prepare(input(),other.ctx)).state,'user_editing');
 assert.equal(other.ctx.draft.submission_started,undefined);
});
