import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import vm from 'node:vm';
import {compactCoverSignature,videoAdapter,shortvideoDOM,inspectVideo,nativeFingerprint,fetchPublicKuaishouVideo} from './shortvideo_common.mjs';
import {kuaishouAdapter, prepareKuaishou as prepare, publishKuaishou as publish, validateKuaishouInput as validate, KUAISHOU_CONFIG as config} from './kuaishou_publish.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xpicks-kuaishou-test-'));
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
    if (src.includes('还有上次未发布的视频')) return false;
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
test('Kuaishou redirect requires one visible published row for this submission, even after a lost toast', async () => {
  for (const mode of ['exact','changed text','different token','different route','stale','future',
    'duplicate','hidden','pending','editor','login','blocked','malformed date']) {
    const {ctx,data} = await prepared(), {page} = ctx;
    const evaluate = page.evaluate.bind(page);
    const url = config.reviewUrl + (mode === 'different route' ? '' : '?status=2&from=publish');
    page.beforeClick = () => Object.assign(page.state, {url, hasEditor:mode === 'editor',
      login:mode === 'login', blocked:mode === 'blocked'});
    const simulate = (fn,arg) => {
      const time = new Date(arg.started + (mode === 'stale' ? -60000 : mode === 'future' ? 300000 : 0));
      const minute = new Date(time.getTime() - time.getTimezoneOffset()*60000).toISOString().slice(0,16).replace('T',' ');
      const fields = {title:arg.caption.replace(/\n/g,' ') + (mode === 'changed text' ? '?' : ''),
        date:mode === 'malformed date' ? '昨天' : minute, status:mode === 'pending' ? '待发布' : '已发布'};
      const row = {checkVisibility:()=>mode !== 'hidden', querySelector:selector=>({
        checkVisibility:()=>true, innerText:fields[selector.split('__').at(-1)]})};
      const document = {documentElement:{getAttribute:()=>mode === 'different token' ? 'wrong' : page.state.token},
        querySelector:()=>mode === 'editor' ? {} : null, querySelectorAll:()=>mode === 'duplicate' ? [row,row] : [row]};
      return vm.runInNewContext('(' + fn + ')(input)', {input:arg,window:{},document,URLSearchParams,location:new URL(url)});
    };
    page.evaluate = async (fn,arg)=>fn.name === 'kuaishouPostReceipt' ? simulate(fn,arg) : evaluate(fn,arg);
    let matched;
    page.onWait = (arg,fn)=>{if (fn.name === 'kuaishouPostReceipt') matched = simulate(fn,arg);};
    const expected = mode === 'exact' ? 'published' : 'uncertain';
    assert.equal((await publish(data,ctx)).state,expected,mode);
    if (!['login','blocked'].includes(mode)) assert.equal(matched,mode === 'exact','wait: ' + mode);
    assert.equal((await publish(data,ctx)).state,expected,mode);
    assert.equal(clicks(page),1,mode);
  }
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

const intendedVideo = {width:1280,height:720,duration:109.087};
const earlierVideo = {width:1920,height:1080,duration:56.5};
function interruptedUpload({fresh = false, inline = false} = {}) {
  const data = input();
  const page = new Page({hasSavedDraft:inline});
  const {ctx,writes} = context(page);
  if (fresh) ctx.freshUpload = ctx.draft.freshUpload = true;
  const adapter = kuaishouAdapter(async () => intendedVideo);
  page.videoInfo = intendedVideo;
  const evaluate = page.evaluate.bind(page);
  page.evaluate = async (fn,arg) => {
    if (String(fn).includes('v.videoWidth')) return page.videoInfo;
    if (String(fn).includes('还有上次未发布的视频') && !String(fn).includes('const shortvideoState')) {
      return page.inlineAllowed ?? inline;
    }
    return evaluate(fn,arg);
  };
  return {data,page,ctx,writes,adapter};
}

test('Kuaishou late restore of a different clip and caption requests a separate editor without touching the first', async () => {
  const {data,page,ctx,writes,adapter}=interruptedUpload();
  const upload=page.setInputFiles.bind(page);
  page.setInputFiles=async(...args)=>{
    await upload(...args);
    page.videoInfo=earlierVideo;
    page.state.text='另一条任务的文案';
  };
  const original=await adapter.prepare(data,ctx);
  assert.equal(original.state,'user_editing');
  assert.equal(original.recovery,'kuaishou_fresh_upload');
  assert.equal(ctx.draft.kuaishou.upload_started,true);
  assert.equal(ctx.draft.kuaishou.media_ready,undefined);
  assert.equal(ctx.draft.kuaishou.last_text,'');
  assert.equal(ctx.draft.submission_started,undefined);
  assert.equal(page.state.text,'另一条任务的文案');
  const copy=structuredClone(writes.at(-1));
  assert.equal((await adapter.prepare(data,ctx)).recovery,'kuaishou_fresh_upload');
  assert.deepEqual(ctx.draft,copy);
  assert.deepEqual(page.actions,['upload']);
});

test('a separate editor uses the inline upload control without discarding or resuming a previous draft', async () => {
  for (const fresh of [false,true]) {
    const {data,page,ctx,adapter}=interruptedUpload({fresh,inline:true});
    assert.equal((await adapter.prepare(data,ctx)).state,'ready');
    assert.equal(ctx.draft.kuaishou.verify_upload,true);
    assert.deepEqual(page.actions,['upload','paste']);
    assert.equal(page.state.text,validate(data).text);
    page.publishSuccess=true;
    assert.equal((await adapter.publish(data,ctx)).state,'published');
    assert.equal((await adapter.publish(data,ctx)).state,'published');
    assert.equal(clicks(page),1);
  }
});

test('a fresh editor never writes over an old video, foreign caption, unknown media or a blocking prompt', async () => {
  for(const kind of ['blocked','editor','old','caption','missing','secondRestore','lateChange']){
    const {data,page,ctx,adapter}=interruptedUpload({fresh:true,inline:true});
    if (kind==='blocked') page.inlineAllowed=false;
    if (kind==='editor') page.onWait=async()=>{page.state.hasEditor=true;page.state.text='手动编辑';};
    if (kind==='old'||kind==='secondRestore') page.videoInfo=earlierVideo;
    if (kind==='missing') page.videoInfo=null;
    const upload=page.setInputFiles.bind(page);
    page.setInputFiles=async(...args)=>{
      await upload(...args);
      if (kind==='caption'||kind==='secondRestore') page.state.text='旧的正文';
    };
    if (kind==='lateChange') {
      const evaluate=page.evaluate.bind(page);
      page.evaluate=async(fn,arg)=>{
        const value=await evaluate(fn,arg);
        if(String(fn).includes('v.videoWidth')) page.state.text='用户正在编辑';
        return value;
      };
    }
    const result=await adapter.prepare(data,ctx);
    assert.equal(result.state,'user_editing',kind);
    assert.equal(result.recovery,undefined,kind);
    assert.deepEqual(page.actions,['blocked','editor'].includes(kind)?[]:['upload'],kind);
    assert.equal(ctx.draft.submission_started,undefined,kind);
  }
});

test('a user edit or ambiguous media identity cannot trigger a new upload',async()=>{
  for(const kind of ['equal','duration','size','unknown','token','pending','form','caption','request','media_ready']) {
    const {data,page,ctx,adapter}=interruptedUpload();
    const upload=page.setInputFiles.bind(page);
    page.setInputFiles=async(...args)=>{
      await upload(...args);page.state.text='编辑中的内容';
      page.videoInfo=kind==='equal'?intendedVideo:kind==='unknown'?null:kind==='duration'?{...earlierVideo,duration:intendedVideo.duration}
        :kind==='size'?{...intendedVideo,duration:earlierVideo.duration}:earlierVideo;
      if(kind==='token')page.state.token='different';
      if(kind==='pending')ctx.draft.kuaishou.operation_pending='cover';
      if(kind==='form')page.state.settingsSafe=false;
      if(kind==='caption')page.state.text=validate(data).text;
      if(kind==='request')ctx.draft.kuaishou.request_hash='different';
      if(kind==='media_ready')ctx.draft.kuaishou.media_ready=true;
    };
    const result=await adapter.prepare(data,ctx);
    assert.equal(result.state,'user_editing',kind);
    assert.equal(result.recovery,undefined,kind);
    assert.deepEqual(page.actions,['upload'],kind);
  }
});

test('a delayed reminder before upload is handled as an inline prompt and a late editor cannot be overwritten', async () => {
  const delayed=interruptedUpload();
  delayed.page.inlineAllowed=true;
  delayed.page.onWait=async args=>{
    if(args===config.selectors) delayed.page.state.hasSavedDraft=true;
  };
  assert.equal((await delayed.adapter.prepare(delayed.data,delayed.ctx)).state,'ready');
  assert.equal(delayed.ctx.draft.kuaishou.verify_upload,true);
  const late=interruptedUpload({fresh:true,inline:true});
  late.ctx.saveDraft=async()=>{
    if(late.ctx.draft.kuaishou?.upload_started)Object.assign(late.page.state,{hasEditor:true,text:'在原生页面编辑'});
  };
  assert.equal((await late.adapter.prepare(late.data,late.ctx)).state,'user_editing');
  assert.equal(late.ctx.draft.kuaishou.upload_started,undefined);
  assert.deepEqual(late.page.actions,[]);
});

function legacyBodyFixture() {
  const cover=path.join(dir,'legacy-approved.jpg');
  if(!fs.existsSync(cover))fs.writeFileSync(cover,'approved-cover');
  const data={...input(),cover_file:cover,tags:['游戏开发']};
  const checked=validate(data);
  const previous={ready:false,target:'gone',token:'old-token',kuaishou:{
    request_hash:checked.request_hash,last_title:'',last_text:'',settings_signature:'defaults',
    upload_started:true,media_ready:true,operation_pending:'body',tags_done:0,
    media_signature:'blob:old-video',cover_signature:'["nullimage/png;base64,AAAA"]',
  }};
  const page=new Page({hasEditor:true,mediaPresent:true,mediaReady:true,initialMediaReady:true,
    mediaSignature:'native:restored',coverSignature:'["blob:recompressed"]',text:checked.text});
  page.fingerprint={available:true,method:'sha256',platform:'kuaishou',
    media:{size:fs.statSync(media).size,sha256:crypto.createHash('sha256').update(fs.readFileSync(media)).digest('hex')},
    covers:[{size:42,sha256:'b'.repeat(64)}],width:1920,height:1080,duration:56.5};
  const {ctx,writes}=context(page);
  ctx.draft={target:'new-target',token:'current-token',ready:false,resumeDraft:previous};
  const adapter=videoAdapter(config,{
    cover:async()=>{page.actions.push('install-approved-cover');page.state.coverSignature='["blob:approved"]';},
    declaration:async()=>{page.actions.push('apply-declaration');},
  });
  return {adapter,data,ctx,page,writes,previous};
}

test('legacy Kuaishou interrupted body resumes only after a dedicated reviewed-cover retry',async()=>{
  const {adapter,data,ctx,page,writes}=legacyBodyFixture();
  const first=await adapter.prepare(data,ctx);
  assert.equal(first.state,'user_editing');assert.equal(first.recovery,'kuaishou_legacy_cover');
  assert.match(first.message,/重试发布/);assert.ok(writes.at(-1).legacy_cover_review);
  assert.deepEqual(page.actions,[]);assert.equal(ctx.draft.submission_started,undefined);
  assert.equal((await adapter.prepare(data,ctx)).state,'user_editing','ordinary publish grants no cover replacement');
  assert.equal((await adapter.prepare({...data,confirm_publish:false,resume_legacy_cover:true},ctx)).state,'user_editing');
  assert.deepEqual(page.actions,[]);
  assert.equal((await adapter.prepare({...data,resume_legacy_cover:true},ctx)).state,'ready');
  assert.equal(ctx.draft.resumeDraft,undefined);assert.equal(ctx.draft.legacy_cover_review,undefined);
  assert.equal(ctx.draft.kuaishou.body_done,true);assert.equal(ctx.draft.kuaishou.cover_done,true);
  assert.equal(ctx.draft.kuaishou.operation_pending,'');
  assert.deepEqual(page.actions,['install-approved-cover','type','apply-declaration']);
  page.publishSuccess=true;
  assert.equal((await adapter.publish(data,ctx)).state,'published');
  assert.equal((await adapter.publish(data,ctx)).state,'published');
  assert.equal(clicks(page),1);assert.equal(page.actions.includes('upload'),false);assert.equal(page.actions.includes('paste'),false);
});

test('legacy recovery never adopts changed copy, request, settings, unknown video bytes or a new cover without review',async()=>{
  for(const kind of ['text','request','settings','video','cover','unavailable','alreadySubmitted','notLegacy','tagProgress','reviewMissing']){
    const {adapter,data,ctx,page,previous}=legacyBodyFixture();
    if(kind!=='reviewMissing')assert.equal((await adapter.prepare(data,ctx)).recovery,'kuaishou_legacy_cover');
    if(kind==='text')page.state.text+='改';
    if(kind==='request')data.title='换个标题';
    if(kind==='settings')page.state.settingsSignature='some-other-settings';
    if(kind==='video')page.fingerprint.media.sha256='a'.repeat(64);
    if(kind==='cover')page.fingerprint.covers[0].sha256='a'.repeat(64);
    if(kind==='unavailable')page.fingerprint={available:false};
    if(kind==='alreadySubmitted')previous.submission_started=true;
    if(kind==='notLegacy')previous.kuaishou.operation_expected=page.state.text;
    if(kind==='tagProgress')previous.kuaishou.tags_done=1;
    const result=await adapter.prepare({...data,resume_legacy_cover:true},ctx);
    assert.equal(result.state,'user_editing',kind);assert.equal(ctx.draft.ready,false,kind);
    assert.equal(ctx.draft.kuaishou,undefined,kind);assert.equal(page.state.token,'',kind);
    assert.deepEqual(page.actions,[],kind);
  }
});

test('legacy recovery checks unchanged form again after reading the native fingerprint',async()=>{
  const {adapter,data,ctx,page}=legacyBodyFixture();
  assert.equal((await adapter.prepare(data,ctx)).recovery,'kuaishou_legacy_cover');
  const evaluate=page.evaluate.bind(page);
  page.evaluate=async(fn,arg)=>{
    const value=await evaluate(fn,arg);
    if(String(fn).includes('const shortvideoFingerprint'))page.state.text+='人工编辑';
    return value;
  };
  const result=await adapter.prepare({...data,resume_legacy_cover:true},ctx);
  assert.equal(result.state,'user_editing');assert.deepEqual(page.actions,[]);
  assert.equal(page.state.token,'');assert.equal(ctx.draft.kuaishou,undefined);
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

test('native date reset is explained and user clearing it permits the same resume retry', async () => {
  const old=await prepared(),previous=structuredClone(old.ctx.draft);
  const settings=JSON.stringify(['素材来源于网络',[],[['请选择日期','']],[]]);
  previous.kuaishou.settings_signature=settings;
  const today=new Date().toLocaleDateString('sv-SE',{timeZone:'Asia/Shanghai'});
  const page=new Page({hasSavedDraft:true});page.restored={...structuredClone(old.ctx.page.state),token:'',settingsSignature:JSON.stringify(['素材来源于网络',[],[['请选择日期',today]],[]])};
  const {ctx}=context(page);ctx.draft={token:'fresh-token',ready:false,resumeDraft:previous};ctx.resumeDraft=previous;
  const first=await prepare(old.data,ctx);assert.equal(first.state,'user_editing');assert.match(first.message,/发生日期/);
  assert.equal(ctx.draft.ready,false);assert.equal(page.actions.length,1);
  page.state.settingsSignature=settings;
  assert.equal((await prepare(old.data,ctx)).state,'ready');
  assert.equal(page.actions.length,1);assert.equal(ctx.draft.resumeDraft,undefined);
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

test('rendered DOM hashes large data covers and waits for a stable native cover before edits', async () => {
  const data='data:image/png;base64,'+'A'.repeat(1024*1024);
  let src=data,now=1000;
  const cover={complete:true,naturalWidth:1280,style:{backgroundImage:''},getAttribute:name=>name==='src'?src:null};
  const editor={childNodes:[],querySelectorAll:()=>[]};
  const video={currentSrc:'blob:https://cp.kuaishou.com/video',readyState:2};
  const file={accept:'video/mp4'};
  const document={
    body:{innerText:''},documentElement:{getAttribute:()=> 'owned-token'},
    querySelector:selector=>selector===config.selectors.editor?editor:selector==='video'?video:null,
    querySelectorAll:selector=>selector===config.selectors.coverImages?[cover]:selector==='input[type=file]'?[file]:[],
  };
  const inspect=vm.runInNewContext('('+shortvideoDOM.toString()+')',{
    document,window:{},location:{href:config.entryUrl,hostname:config.host,pathname:'/article/publish/video'},
    crypto:crypto.webcrypto,TextEncoder,URL,Node:{TEXT_NODE:3,ELEMENT_NODE:1},Date:{now:()=>now},
    getComputedStyle:()=>({pointerEvents:'auto'}),
  });
  const first=await inspect(config);
  assert.equal(first.coverSignature,compactCoverSignature(JSON.stringify([data])));
  assert.ok(first.coverSignature.length<100,'no base64 is retained in the returned snapshot');
  assert.equal(first.initialMediaReady,false);
  assert.equal(await inspect({...config,waitFor:{kind:'initialMedia'}}),false);
  src='blob:https://cp.kuaishou.com/first-frame';
  assert.equal(await inspect({...config,waitFor:{kind:'initialMedia'}}),false);
  now+=300;assert.equal(await inspect({...config,waitFor:{kind:'initialMedia'}}),false);
  src='blob:https://cp.kuaishou.com/completed-cover';
  now+=150;assert.equal(await inspect({...config,waitFor:{kind:'initialMedia'}}),false);
  now+=401;assert.equal(await inspect({...config,waitFor:{kind:'initialMedia'}}),true);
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

const publicVideoURL='https://v1-cp.ssrcdn.com/ksc2/visible-fixture-video.mp4?signature=fixture';
test('public CDN fallback hashes bounded bytes without credentials or automatic redirects', async () => {
  const bytes=new TextEncoder().encode('approved-public-fixture-video');const calls=[];
  const result=await fetchPublicKuaishouVideo(publicVideoURL,{fetchImpl:async(url,options)=>{
    calls.push({url,options});return new Response(bytes,{status:200,headers:{'content-type':'video/mp4','content-length':String(bytes.length)}});
  }});
  assert.deepEqual(result,{sha256:crypto.createHash('sha256').update(bytes).digest('hex'),size:bytes.length});
  assert.equal(calls.length,1);assert.equal(calls[0].url,publicVideoURL);
  assert.equal(calls[0].options.credentials,'omit');assert.equal(calls[0].options.redirect,'manual');
  assert.equal(calls[0].options.headers,undefined);assert.ok(calls[0].options.signal);
});

test('public CDN fallback rejects every unobserved origin, path, port and credential URL before network', async () => {
  const invalid=[
    'http://v1-cp.ssrcdn.com/ksc2/demo.mp4',
    'https://v1-cp.ssrcdn.com.evil.invalid/ksc2/demo.mp4',
    'https://user:password@v1-cp.ssrcdn.com/ksc2/demo.mp4',
    'https://v1-cp.ssrcdn.com:8443/ksc2/demo.mp4',
    'https://v1-cp.ssrcdn.com/api/private',
    'https://v1-cp.ssrcdn.com/ksc2/nested/demo.mp4',
    'https://v1-cp.ssrcdn.com/ksc2/demo.jpg',
    'https://v1-cp.ssrcdn.com/ksc2/demo.mp4#fragment',
    'https://127.0.0.1/ksc2/demo.mp4',
  ];
  for(const url of invalid) {
    let calls=0;
    assert.equal(await fetchPublicKuaishouVideo(url,{fetchImpl:async()=>{calls++;throw new Error('must not fetch');}}),null);
    assert.equal(calls,0);
  }
});

test('public CDN fallback only follows a validated same-host media redirect', async () => {
  const calls=[];const data=new Uint8Array([1,2,3,4]);
  const result=await fetchPublicKuaishouVideo(publicVideoURL,{fetchImpl:async(url,options)=>{
    calls.push(url);assert.equal(options.redirect,'manual');
    return calls.length===1?new Response(null,{status:302,headers:{location:'/ksc2/redirected.mp4?signature=fixture'}})
      :new Response(data,{status:200,headers:{'content-type':'application/octet-stream'}});
  }});
  assert.equal(result.size,4);assert.equal(calls.length,2);
  assert.equal(calls[1],'https://v1-cp.ssrcdn.com/ksc2/redirected.mp4?signature=fixture');
  for(const location of ['https://external.invalid/media.mp4','https://secret@v1-cp.ssrcdn.com/ksc2/test.mp4','/account/private']) {
    let count=0;
    assert.equal(await fetchPublicKuaishouVideo(publicVideoURL,{fetchImpl:async()=>{
      count++;return new Response(null,{status:302,headers:{location}});
    }}),null);
    assert.equal(count,1,'an unsafe redirect must not be requested');
  }
  let loops=0;
  assert.equal(await fetchPublicKuaishouVideo(publicVideoURL,{fetchImpl:async()=>{
    loops++;return new Response(null,{status:302,headers:{location:'/ksc2/loop.mp4'}});
  }}),null);
  assert.equal(loops,4);
});

test('public CDN fallback rejects declared and streamed oversize bodies and cancels them', async () => {
  let cancelled=false,read=false;
  const tooLarge={status:200,headers:new Headers({'content-length':String(64*1024**2+1)}),
    body:{cancel:async()=>{cancelled=true;},getReader:()=>{read=true;throw new Error('must not read');}}};
  assert.equal(await fetchPublicKuaishouVideo(publicVideoURL,{fetchImpl:async()=>tooLarge}),null);
  assert.equal(cancelled,true);assert.equal(read,false);
  cancelled=false;let reads=0;const chunk=new Uint8Array(1024**2);
  const streamed={status:200,headers:new Headers({'content-type':'video/mp4'}),body:{getReader:()=>({
    read:async()=>{reads++;return {done:false,value:chunk};},cancel:async()=>{cancelled=true;},
  })}};
  assert.equal(await fetchPublicKuaishouVideo(publicVideoURL,{fetchImpl:async()=>streamed}),null);
  assert.equal(reads,65);assert.equal(cancelled,true);
});

test('public CDN fallback has a total deadline including stalled body reads', async () => {
  let cancelled=false;
  const stalled={status:200,headers:new Headers(),body:{getReader:()=>({
    read:async()=>new Promise(()=>{}),cancel:async()=>{cancelled=true;},
  })}};
  assert.equal(await fetchPublicKuaishouVideo(publicVideoURL,{fetchImpl:async()=>stalled,timeoutMs:5}),null);
  assert.equal(cancelled,true);
  assert.equal(await fetchPublicKuaishouVideo(publicVideoURL,{fetchImpl:async()=>new Response('not-video',{status:200,headers:{'content-type':'text/html'}})}),null);
});

test('native fingerprint combines only the observed public video with native browser cover hashes', async () => {
  const bytes=new Uint8Array([4,3,2,1]);const covers=[{sha256:'a'.repeat(64),size:123}];
  const page={evaluate:async()=>({available:false,public_video_fallback:{
    url:publicVideoURL,covers,width:1280,height:720,duration:12.5,
  }})};
  const result=await nativeFingerprint(page,config,{fetchImpl:async()=>new Response(bytes,{status:200})});
  assert.deepEqual(result,{available:true,method:'sha256',platform:'kuaishou',
    media:{sha256:crypto.createHash('sha256').update(bytes).digest('hex'),size:4},covers,width:1280,height:720,duration:12.5});
  assert.equal(JSON.stringify(result).includes('signature=fixture'),false,'signed media URLs are not persisted');
  let calls=0;page.evaluate=async()=>({available:false,public_video_fallback:{
    url:'https://unobserved.invalid/video.mp4',covers,width:1280,height:720,duration:12.5,
  }});
  assert.deepEqual(await nativeFingerprint(page,config,{fetchImpl:async()=>{calls++;}}),{available:false});
  assert.equal(calls,0);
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

for (const phase of ['click', 'receipt wait', 'locked receipt read']) {
  test('native control interruption during ' + phase + ' preserves the submit lock and blocks the workspace', async () => {
    const {ctx,data} = await prepared();
    const failure = new Error('Browser permission prompt requires user action.');
    if (phase === 'click') ctx.page.beforeClick = () => { throw failure; };
    if (phase === 'receipt wait') ctx.page.onWait = (arg,fn) => {
      if (String(fn).includes('__xpicksShortvideoReceipt')) throw failure;
    };
    if (phase === 'locked receipt read') {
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

test('a real click receipt can survive native management navigation losing the DOM token',async()=>{
 for(const mode of ['exact','different-target','different-caption','duplicate','wrong-time']){
  const {ctx,data}=await prepared(),page=ctx.page;
  ctx.draft.target='owned-native-tab';
  const original=page.evaluate.bind(page);
  page.beforeClick=()=>Object.assign(page.state,{url:config.reviewUrl,hasEditor:false,token:''});
  page.evaluate=async(fn,arg)=>{
   if(fn.name!=='kuaishouPostReceipt')return original(fn,arg);
   const time=new Date(arg.started+(mode==='wrong-time'?-60000:0));
   const date=new Date(time.getTime()-time.getTimezoneOffset()*60000).toISOString().slice(0,16).replace('T',' ');
   const values={title:arg.caption+(mode==='different-caption'?'?':''),date,status:'已发布'};
   const row={checkVisibility:()=>true,querySelector:selector=>({checkVisibility:()=>true,innerText:values[selector.split('__').at(-1)]})};
   const document={documentElement:{getAttribute:()=>''},querySelector:()=>null,querySelectorAll:()=>mode==='duplicate'?[row,row]:[row]};
   return vm.runInNewContext('('+fn+')(input)',{input:arg,window:{},document,URLSearchParams,location:new URL(config.reviewUrl)});
  };
  if(mode==='different-target')page.onWait=(arg,fn)=>{if(fn.name==='kuaishouPostReceipt')ctx.draft.target='different-tab';};
  const expected=mode==='exact'?'published':'uncertain';
  assert.equal((await publish(data,ctx)).state,expected,mode);
  assert.equal((await publish(data,ctx)).state,expected,mode);
  assert.equal(clicks(page),1,mode);
 }
});
