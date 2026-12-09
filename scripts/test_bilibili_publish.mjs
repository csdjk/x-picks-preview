import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {prepareBilibili,publishBilibili,validateBilibiliInput,BILIBILI_ENTRY_URL,BILIBILI_SELECTORS} from './bilibili_publish.mjs';
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'xpicks-bilibili-'));
const media=path.join(dir,'sample.mp4');fs.writeFileSync(media,'private adapter fixture');
test.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
const data=()=>({title:'把石头捶圆，竟然能做成游戏！',text:'转一圈又看见个凸角！\n\n原作者的演示。',tags:['独立游戏','游戏开发'],media_file:media,mime:'video/mp4',source_url:'https://x.com/pokapokagames/status/2129893851510829130',original:false,draft_key:'edition/event',confirm_publish:true});
class FakePage {
 constructor(overrides={}) {
  this.state={url:BILIBILI_ENTRY_URL,isCreator:true,login:false,challenge:false,token:'',success:false,resultLink:'',
   title:'',text:'',source:'',tags:[],tagInput:'',copyright:'',category:'',hasTitle:false,hasEditor:false,hasSource:false,hasTags:false,
   hasCategory:true,aiDeclared:false,mediaPresent:false,mediaReady:false,fileNames:[],uploadBusy:false,uploadFailed:false,
   mediaSignature:'empty',coverSignature:'',coverReady:false,coverOpen:false,cropOpen:false,userCoverSelected:false,
   settingsSignature:'default',settingsEmpty:true,safeInitialSettings:true,receiptTitle:'',receiptSignature:'',submitEnabled:true,errors:[],...overrides};
  this.actions=[];this.pending='';
  this.keyboard={paste:async({text})=>{this.actions.push('paste');this.state.text=text;}};
 }
 async evaluate(fn,arg) {
  const src=String(fn);
  if(src.includes('const categoryNode'))return structuredClone(this.state);
  if(src.includes("setAttribute('data-xpicks-bilibili-token'")){this.state.token=arg;return;}
  if(src.includes('data-xpicks-bilibili-choice')){this.pending=arg;return this.missingChoice!==arg;}
  if(src.includes("tagName==='TEXTAREA'"))return true;
  if(src.includes('data-xpicks-bilibili-cover-file'))return true;
  throw new Error('unexpected evaluation '+src.slice(0,80));
 }
 async goto(url){this.actions.push('goto');this.state.url=url;this.state.isCreator=true;}
 async waitForFunction(fn){this.onWait?.(String(fn));return true;}
 async focus(){}
 async setInputFiles(selector,files) {
  this.actions.push('upload:'+selector);
  if(selector.includes('cover-file')){this.state.coverSignature='cover:custom';this.state.coverReady=true;this.afterMutation?.('cover');return;}
  const auto=path.basename(files[0],path.extname(files[0]));
  Object.assign(this.state,{title:auto,hasTitle:true,hasEditor:true,hasTags:true,mediaPresent:true,mediaReady:true,copyright:'original',
   fileNames:[path.basename(files[0])],mediaSignature:'video:1',coverSignature:'cover:auto',coverReady:true,...this.afterUpload});
 }
 async fill(selector,text) {
  this.actions.push('fill:'+selector);
  if(selector===BILIBILI_SELECTORS.title)this.state.title=text;
  else if(selector===BILIBILI_SELECTORS.editor)this.state.text=text;
  else if(selector===BILIBILI_SELECTORS.source)this.state.source=text;
  else if(selector===BILIBILI_SELECTORS.tags){this.pendingTag=text;this.state.tagInput=text;}
  this.afterMutation?.(selector);
 }
 async press(selector,key){this.actions.push('press:'+key);if(selector===BILIBILI_SELECTORS.tags&&key==='Enter'){this.state.tags.push(this.pendingTag);this.state.tagInput='';this.afterMutation?.('tags');}}
 async click(selector) {
  this.actions.push('click:'+selector);
  if(selector===BILIBILI_SELECTORS.publish) {
   this.beforeSubmit?.();
   if(this.clickError)throw new Error('receipt interrupted');
   if(this.publishSuccess){this.state.success=true;this.state.resultLink='https://www.bilibili.com/video/BV1234567890';this.state.receiptTitle=this.receiptTitle??this.state.title;this.state.receiptSignature='new-success';}
  } else {
   if(this.pending==='转载'){this.state.copyright='repost';this.state.hasSource=true;}
   if(this.pending==='含AI生成内容'||this.pending==='由AI生成')this.state.aiDeclared=true;
   if(this.pending==='更换封面')this.state.coverOpen=true;
   if(this.pending==='完成')this.state.coverOpen=false;
   if(this.pending==='计算机技术'||this.pending==='单机游戏')this.state.category=this.pending;
   this.afterMutation?.(this.pending);
  }
 }
}
function context(page=new FakePage()){const writes=[];const ctx={page,draft:{},saveDraft:async()=>writes.push(structuredClone(ctx.draft))};return {ctx,writes};}
async function ready(input=data(),page=new FakePage()){const bundle=context(page);assert.equal((await prepareBilibili(input,bundle.ctx)).state,'ready');return {...bundle,input};}
const submissions=page=>page.actions.filter(x=>x==='click:'+BILIBILI_SELECTORS.publish).length;
test('validate conservative title, description, tags and real repost source before browser access',async()=>{
 const {ctx}=context();
 for(const change of [{title:'字'.repeat(81)},{title:'🙂'.repeat(41)},{text:'字'.repeat(2001)},{tags:[]},{tags:['a,b']},{tags:['a'.repeat(21)]},{source_url:''},{source_url:'javascript:alert(1)'},{original:true},{mime:'image/png'},{media_file:path.join(dir,'missing.mp4')}]) {
  assert.equal((await prepareBilibili({...data(),...change},ctx)).state,'error');
 }
 assert.deepEqual(ctx.page.actions,[]);
 assert.equal(validateBilibiliInput({...data(),title:'🙂'.repeat(40)}).title.length,80);
});
test('prepare selects repost, fills source and copy, adds native tags, but never submits',async()=>{
 const {ctx,writes}=await ready();
 assert.equal(ctx.page.state.copyright,'repost');assert.equal(ctx.page.state.source,data().source_url);
 assert.deepEqual(ctx.page.state.tags,data().tags);assert.equal(ctx.draft.ready,true);assert.equal(submissions(ctx.page),0);
 assert.ok(writes.some(d=>d.bilibili.upload_started&&!d.ready));assert.equal(ctx.draft.submission_started,undefined);
});
test('prepared draft resumes with no second upload or field modification',async()=>{
 const {ctx,input}=await ready();ctx.page.actions=[];
 assert.equal((await prepareBilibili(input,ctx)).state,'ready');assert.deepEqual(ctx.page.actions,[]);
});
test('preexisting content, source, video or native tags is preserved',async()=>{
 for(const change of [{title:'自己的标题'},{text:'自己的简介'},{source:'https://example.com'},{tags:['自己的标签']},{mediaPresent:true},{coverOpen:true}]) {
  const {ctx}=context(new FakePage(change));assert.equal((await prepareBilibili(data(),ctx)).state,'user_editing');
  assert.deepEqual(ctx.page.actions,[]);assert.equal(ctx.draft.token,undefined);
 }
});
test('login and verification pause before uploading',async()=>{
 for(const [change,expected] of [[{login:true},'login'],[{challenge:true},'user_editing']]) {
  const {ctx}=context(new FakePage(change));assert.equal((await prepareBilibili(data(),ctx)).state,expected);assert.deepEqual(ctx.page.actions,[]);
 }
});
test('browser permission interruption returns a user step without replacing the page',async()=>{
 const {ctx}=context();ctx.page.setInputFiles=async()=>{throw new Error('A browser permission prompt for notifications has appeared');};
 assert.equal((await prepareBilibili(data(),ctx)).state,'user_editing');assert.equal(submissions(ctx.page),0);
});
test('cleared fields, removed media, changed attribution and settings prevent publication',async()=>{
 for(const change of [{title:''},{text:''},{source:''},{copyright:'original'},{tags:[]},{mediaSignature:'replaced'}, {coverSignature:'other-cover'},{settingsSignature:'private'}, {token:''}]) {
  const {ctx,input}=await ready();Object.assign(ctx.page.state,change);ctx.page.actions=[];
  const result=await publishBilibili(input,ctx);
  assert.equal(result.state,'user_editing');
  assert.equal(submissions(ctx.page),0);assert.equal(ctx.draft.submission_started,undefined);
 }
});
test('a changed requested title or source cannot overwrite the same browser draft',async()=>{
 const {ctx,input}=await ready();ctx.page.actions=[];
 assert.equal((await prepareBilibili({...input,title:'新标题'},ctx)).state,'user_editing');
 assert.equal((await prepareBilibili({...input,source_url:'https://example.com/other'},ctx)).state,'user_editing');
 assert.deepEqual(ctx.page.actions,[]);
});
test('AI content must have the native declaration before ready',async()=>{
 const {ctx,input}=await ready({...data(),ai_generated:true});assert.equal(ctx.page.state.aiDeclared,true);
 ctx.page.state.aiDeclared=false;assert.equal((await publishBilibili(input,ctx)).state,'user_editing');assert.equal(submissions(ctx.page),0);
});
test('a supplied cover is installed and its later replacement blocks publishing',async()=>{
 const cover=path.join(dir,'cover.jpg');fs.writeFileSync(cover,'image fixture');
 const {ctx,input}=await ready({...data(),cover_file:cover});assert.equal(ctx.draft.bilibili.cover_done,true);
 ctx.page.state.coverSignature='user-cover';assert.equal((await publishBilibili(input,ctx)).state,'user_editing');
});
test('missing source selector or unresolved category never returns ready',async()=>{
 const page=new FakePage();page.missingChoice='转载';const {ctx}=context(page);
 assert.equal((await prepareBilibili(data(),ctx)).state,'user_editing');assert.equal(ctx.draft.ready,false);
 const p2=new FakePage({hasCategory:true});p2.missingChoice='请选择分区';const c2=context(p2);
 assert.equal((await prepareBilibili(data(),c2.ctx)).state,'user_editing');assert.equal(c2.ctx.draft.ready,false);
});
test('explicit authorization is required before any final submission',async()=>{
 const {ctx,input}=await ready();ctx.page.actions=[];
 assert.equal((await publishBilibili({...input,confirm_publish:false},ctx)).state,'error');assert.deepEqual(ctx.page.actions,[]);
});
test('a durable started marker precedes the sole submit click and a positive result is saved',async()=>{
 const {ctx,input,writes}=await ready();ctx.page.beforeSubmit=()=>assert.equal(writes.at(-1).submission_started,true);ctx.page.publishSuccess=true;
 assert.equal((await publishBilibili(input,ctx)).state,'published');assert.equal(ctx.draft.published,true);assert.equal(submissions(ctx.page),1);
 assert.equal((await publishBilibili(input,ctx)).state,'published');assert.equal(submissions(ctx.page),1);
});
test('ambiguous or missing receipts stay locked across retry and preparation',async()=>{
 for(const failure of [false,true]) {
  const {ctx,input}=await ready();ctx.page.clickError=failure;
  assert.equal((await publishBilibili(input,ctx)).state,'uncertain');assert.equal((await publishBilibili(input,ctx)).state,'uncertain');
  assert.equal((await prepareBilibili(input,ctx)).state,'uncertain');assert.equal(submissions(ctx.page),1);
 }
});
test('failed durable persistence prevents submission',async()=>{
 const {ctx,input}=await ready();ctx.saveDraft=async()=>{throw new Error('disk full');};
 assert.equal((await publishBilibili(input,ctx)).state,'uncertain');assert.equal(submissions(ctx.page),0);
});
test('stale success or a disabled native action cannot be treated as new publication',async()=>{
 for(const change of [{success:true},{submitEnabled:false},{uploadBusy:true},{mediaReady:false},{coverOpen:true},{errors:['标题超限']}]) {
  const {ctx,input}=await ready();Object.assign(ctx.page.state,change);
  const result=await publishBilibili(input,ctx);assert.ok(['error','user_editing'].includes(result.state));
  assert.equal(submissions(ctx.page),0);assert.equal(ctx.draft.submission_started,undefined);
 }
});
test('an explicit later receipt can resolve uncertainty without another click',async()=>{
 const {ctx,input}=await ready();assert.equal((await publishBilibili(input,ctx)).state,'uncertain');
 ctx.page.state.success=true;ctx.page.state.resultLink='https://www.bilibili.com/video/BV1234567890';ctx.page.state.receiptTitle=input.title;ctx.page.state.receiptSignature='later-success';
 assert.equal((await publishBilibili(input,ctx)).state,'published');assert.equal(submissions(ctx.page),1);
});

test('a preassigned random runner token is claimed on a fresh page',async()=>{
 const {ctx}=context();ctx.draft.token='preassigned-random-job-token';
 assert.equal((await prepareBilibili(data(),ctx)).state,'ready');assert.equal(ctx.page.state.token,'preassigned-random-job-token');
});
test('edits made during upload wait are not adopted as a new baseline or overwritten',async()=>{
 for(const change of [{source:'https://example.com/user-source'},{tags:['自己的标签']},{tagInput:'正在输入'},{copyright:'repost'},{category:'用户分区'},
   {text:'手写内容'},{title:'用户标题'},{aiDeclared:true},{settingsSignature:'private'}, {userCoverSelected:true}]) {
  const page=new FakePage();page.onWait=fn=>{if(fn.includes('上传完成'))Object.assign(page.state,change);};
  const {ctx}=context(page);assert.equal((await prepareBilibili(data(),ctx)).state,'user_editing');
  assert.equal(page.actions.some(a=>a.startsWith('fill:')),false);assert.equal(submissions(page),0);
  for(const [key,value] of Object.entries(change))assert.deepEqual(page.state[key],value);
 }
});
test('concurrent edits to another field during each metadata action are preserved',async()=>{
 for(const stage of [BILIBILI_SELECTORS.source,BILIBILI_SELECTORS.title,BILIBILI_SELECTORS.editor,'tags','转载','单机游戏','含AI生成内容']) {
  const page=new FakePage();page.afterMutation=action=>{if(action===stage)page.state.source='https://example.com/user-edited';};
  const {ctx}=context(page),input={...data(),ai_generated:true};
  const result=await prepareBilibili(input,ctx);
  assert.equal(result.state,'user_editing',stage);assert.equal(page.state.source,'https://example.com/user-edited');assert.equal(submissions(page),0);
 }
});
test('unmounted or unsafe upload metadata is never accepted as system-owned copy',async()=>{
 for(const change of [{source:'https://example.com/existing'},{tags:['existing']},{tagInput:'unfinished'},{category:'用户分区'},{aiDeclared:true}]) {
  const page=new FakePage();page.afterUpload=change;const {ctx}=context(page);
  assert.equal((await prepareBilibili(data(),ctx)).state,'user_editing');assert.equal(submissions(page),0);
  assert.equal(page.actions.some(a=>a.startsWith('fill:')),false);
 }
});
test('an owned pending upload resumes without replacing the video',async()=>{
 const page=new FakePage();page.afterUpload={mediaReady:false,uploadBusy:true};const {ctx}=context(page),input=data();
 assert.equal((await prepareBilibili(input,ctx)).state,'user_editing');
 Object.assign(page.state,{mediaReady:true,uploadBusy:false,mediaSignature:'completed:1'});
 assert.equal((await prepareBilibili(input,ctx)).state,'ready');
 assert.equal(page.actions.filter(a=>a==='upload:'+BILIBILI_SELECTORS.upload).length,1);
});
test('category and loaded cover are required before readiness',async()=>{
 for(const change of [{hasCategory:false},{coverReady:false}]) {
  const page=new FakePage();page.afterUpload=change;const {ctx}=context(page);
  assert.equal((await prepareBilibili(data(),ctx)).state,'user_editing');assert.equal(ctx.draft.ready,false);
 }
});
test('foreign, unmatched or stale success cannot resolve a submitted job',async()=>{
 for(const change of [{isCreator:false},{receiptTitle:'其他作品标题'},{receiptSignature:''}]) {
  const {ctx,input}=await ready();
  assert.equal((await publishBilibili(input,ctx)).state,'uncertain');
  Object.assign(ctx.page.state,{success:true,receiptTitle:input.title,receiptSignature:'new-proof',...change});
  assert.equal((await publishBilibili(input,ctx)).state,'uncertain');assert.equal(submissions(ctx.page),1);
 }
});
