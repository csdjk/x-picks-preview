import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
import crypto from 'node:crypto';
import {prepareBilibili,publishBilibili,validateBilibiliInput,inspectBilibili,BILIBILI_ENTRY_URL,BILIBILI_SELECTORS} from './bilibili_publish.mjs';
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
  this.keyboard={insertText:async(text)=>{this.actions.push('paste');this.state.text=text;}};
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
test('transient lock persistence failures can retry only after an unused lock is durably cleared',async()=>{
 for(const failure of ['throw','false']) {
  const {ctx,input,writes}=await ready();const save=ctx.saveDraft;let fail=true;
  ctx.saveDraft=async()=>{
   if(fail&&ctx.draft.submission_started) {
    fail=false;if(failure==='false')return false;throw new Error('temporary disk failure');
   }
   return save();
  };
  const outcome=await publishBilibili(input,ctx);
  assert.equal(outcome.state,'error');assert.match(outcome.message,/尚未提交/);
  assert.equal(submissions(ctx.page),0);assert.equal(ctx.draft.submission_started,undefined);
  assert.equal(writes.at(-1).submission_started,undefined);
  ctx.page.publishSuccess=true;
  assert.equal((await publishBilibili(input,ctx)).state,'published');assert.equal(submissions(ctx.page),1);
 }
});
test('a final read failure before browser input releases only this invocation lock',async()=>{
 for(const message of ['rendered DOM unavailable','Browser permission prompt requires user action.']) {
  const {ctx,input,writes}=await ready();const evaluate=ctx.page.evaluate.bind(ctx.page);let fail=true;
  ctx.page.evaluate=async(fn,arg)=>{
   if(fail&&ctx.draft.submission_started&&String(fn).includes('const categoryNode')){fail=false;throw new Error(message);}
   return evaluate(fn,arg);
  };
  const outcome=await publishBilibili(input,ctx);
  assert.equal(outcome.state,message.includes('permission')?'user_editing':'error');
  assert.equal(Boolean(outcome.workspace_blocked),message.includes('permission'));
  assert.equal(submissions(ctx.page),0);assert.equal(ctx.draft.submission_started,undefined);
  assert.equal(writes.at(-1).submission_started,undefined);
  ctx.page.publishSuccess=true;
  assert.equal((await publishBilibili(input,ctx)).state,'published');assert.equal(submissions(ctx.page),1);
 }
});
test('a prior submission lock is never cleared by a retry that cannot prove whether input happened',async()=>{
 const {ctx,input}=await ready();ctx.draft.submission_started=true;ctx.draft.submission_started_at='2026-12-10T00:00:00.000Z';
 ctx.draft.bilibili.submission_url=BILIBILI_ENTRY_URL;
 let writes=0;ctx.saveDraft=async()=>{writes++;};
 assert.equal((await publishBilibili(input,ctx)).state,'uncertain');
 assert.equal(ctx.draft.submission_started,true);assert.equal(submissions(ctx.page),0);assert.equal(writes,0);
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

// Sanitized native markup fixtures exercise the actual parser, not FakePage state.
const domRequire=createRequire(import.meta.url);
const {parseHTML}=domRequire(process.env.X_PICKS_DOM_TEST_MODULE||
  fileURLToPath(new URL('../../Temp/x-picks-ui-dom-test/node_modules/linkedom',import.meta.url)));
async function inspectMarkup(html,setup=()=>{}) {
 const {window}=parseHTML(html);
 const hidden=el=>{for(let p=el;p?.nodeType===1;p=p.parentElement)if(p.hasAttribute('hidden')||p.style.display==='none'||p.style.visibility==='hidden')return true;return false;};
 const style=el=>({display:hidden(el)?'none':el.style.display||'block',visibility:el.style.visibility||'visible',pointerEvents:el.style.pointerEvents||'auto'});
 window.getComputedStyle=style;
 window.HTMLElement.prototype.getBoundingClientRect=function(){return {width:hidden(this)?0:100,height:hidden(this)?0:30,left:0,top:0,right:100,bottom:30};};
 for(const input of window.document.querySelectorAll('input'))input.checked=input.hasAttribute('checked');
 setup(window.document);
 const values={window,document:window.document,getComputedStyle:style,location:new URL(BILIBILI_ENTRY_URL)};
 const before=Object.fromEntries(Object.keys(values).map(key=>[key,Object.getOwnPropertyDescriptor(globalThis,key)]));
 for(const [key,value] of Object.entries(values))Object.defineProperty(globalThis,key,{value,writable:true,configurable:true});
 try {return {state:await inspectBilibili({evaluate:async(fn,arg)=>fn(arg)}),document:window.document};}
 finally {for(const [key,descriptor] of Object.entries(before)){if(descriptor)Object.defineProperty(globalThis,key,descriptor);else delete globalThis[key];}}
}
const markup=name=>fs.readFileSync(new URL('fixtures/bilibili/'+name+'.html',import.meta.url),'utf8');
const completedFrame='<div class="video-complete"><div class="content-wrapper"><div class="step-des">稿件投递成功</div></div></div>';
const completedMarkup=contents=>'<html><body>'+contents+'</body></html>';
test('the creator frame completion page resolves a locked Bilibili submission without a second click',async()=>{
 const {ctx,input,writes}=await ready();
 assert.equal((await publishBilibili(input,ctx)).state,'uncertain');
 const {state}=await inspectMarkup(completedMarkup(
   '<a href="https://www.bilibili.com/video/BVotheritem">其他视频</a>'+completedFrame),
   doc=>doc.documentElement.setAttribute('data-xpicks-bilibili-token',ctx.draft.token));
 assert.equal(state.success,true);
 assert.equal(state.hasEditor,false);
 assert.equal(state.receiptTitle,'');
 assert.equal(state.resultLink,'');
 ctx.page.state=state;
 const result=await prepareBilibili(input,ctx);
 assert.equal(result.state,'published');
 assert.equal(result.url,'https://member.bilibili.com/platform/upload-manager/article');
 assert.equal(writes.at(-1).published,true);
 assert.equal((await publishBilibili(input,ctx)).state,'published');
 assert.equal(submissions(ctx.page),1);
});
test('native frame receipts reject duplicate, hidden, out-of-context and still-editable messages',async()=>{
 for(const content of [
  completedFrame+completedFrame,completedFrame.replace('class="step-des"','hidden class="step-des"'),
  completedFrame.replace('稿件投递成功','稿件投递成功后可查看进度'),
  '<div class="step-des">稿件投递成功</div>',
  '<div contenteditable="true">'+completedFrame+'</div>',
  completedFrame+'<input placeholder="请输入标题">',
  completedFrame+'<textarea placeholder="视频简介"></textarea>',
  completedFrame+'<div class="submit-add">立即投稿</div>',
  completedFrame+'<div role="alert">投稿失败</div>',
  completedFrame+'<div>请完成安全验证</div>']) {
  const {state}=await inspectMarkup(completedMarkup(content));
  assert.equal(state.success,false,content);
 }
});
test('the success step alone cannot unlock the wrong tab, draft, receipt or route',async()=>{
 const {state}=await inspectMarkup(completedMarkup(completedFrame));
 assert.equal(state.success,true);
 for(const kind of ['token','empty','stale','origin','route','title']) {
  const {ctx,input}=await ready();
  assert.equal((await publishBilibili(input,ctx)).state,'uncertain');
  ctx.page.state={...state,token:ctx.draft.token};
  if(kind==='token')ctx.page.state.token='foreign';
  if(kind==='empty')ctx.draft.token=ctx.page.state.token='';
  if(kind==='stale')ctx.draft.bilibili.before_receipt=state.receiptSignature;
  if(kind==='origin')ctx.page.state.isCreator=false;
  if(kind==='route')ctx.page.state.url=BILIBILI_ENTRY_URL+'?new=other';
  if(kind==='title')ctx.page.state.receiptTitle='另一份作品';
  assert.equal((await prepareBilibili(input,ctx)).state,'uncertain',kind);
  assert.equal(submissions(ctx.page),1);
  assert.equal(ctx.draft.published,undefined);
 }
});
test('the submit wait recognizes the native completion step in the same round',async()=>{
 const {ctx,input}=await ready();
 const {state}=await inspectMarkup(completedMarkup(completedFrame),
   doc=>doc.documentElement.setAttribute('data-xpicks-bilibili-token',ctx.draft.token));
 ctx.page.onWait=src=>{if(src.includes('稿件投递成功'))ctx.page.state=state;};
 assert.equal((await publishBilibili(input,ctx)).state,'published');
 assert.equal(submissions(ctx.page),1);
});
test('actual native zero-percent upload is busy and its labels are not selected tags',async()=>{
 const {state}=await inspectMarkup(markup('uploading'));
 assert.equal(state.hasEditor,true);assert.equal(state.hasStatement,true);
 assert.equal(state.uploadBusy,true);assert.equal(state.mediaReady,false);
 assert.deepEqual(state.fileNames,['sample']);assert.deepEqual(state.tags,[]);
 assert.equal(state.hasCategory,true);assert.equal(state.category,'游戏');
 assert.equal(state.coverReady,false);assert.equal(state.coverSignature,'');
});
test('actual completed upload reads native auto tags, Quill copy and span submit',async()=>{
 const {state,document}=await inspectMarkup(markup('uploaded'),doc=>{
  doc.querySelector('.archive-info-editor[editor_id="desc_at_editor"] .ql-editor').innerHTML='<p>只保留简介</p><p><br></p><p>第二段！</p>';
  doc.body.insertAdjacentHTML('beforeend','<textarea placeholder="填写简介">aaaaaaaa</textarea><div class="ql-clipboard" contenteditable="true">ignore me</div>');
 });
 assert.equal(state.uploadBusy,false);assert.equal(state.mediaReady,true);
 assert.deepEqual(state.tags,['生活记录','记录','学习']);
 assert.equal(state.text,'只保留简介\n\n第二段！');
 assert.equal(state.submitEnabled,true);
 assert.equal(document.querySelector('[data-xpicks-bilibili-publish]').className,'submit-add');
});
test('native statement selection is read from its value, never the visible option list',async()=>{
 const {state}=await inspectMarkup(markup('uploaded'),doc=>{
  doc.querySelector('.creation-statement-container input').value='含AI生成内容';
  doc.querySelector('.bcc-select-list-wrap').style.display='';
 });
 assert.equal(state.statement,'含AI生成内容');assert.equal(state.aiDeclared,true);
 assert.notEqual(state.copyright,'original');
});
test('native category is scoped to the partition control instead of unrelated selects',async()=>{
 const {state}=await inspectMarkup(markup('uploaded'),doc=>{
  doc.body.insertAdjacentHTML('beforeend','<p class="select-item-cont">其他下拉值</p>');
 });
 assert.equal(state.hasCategory,true);assert.equal(state.category,'游戏');
});
test('new native disabled submit cannot be clicked',async()=>{
 const {state}=await inspectMarkup(markup('uploaded'),doc=>doc.querySelector('.submit-add').classList.add('disabled'));
 assert.equal(state.submitEnabled,false);
});
test('draft edits during durable submit persistence stay preserved and release the unused lock',async()=>{
 const {ctx,input,writes}=await ready();const save=ctx.saveDraft;
 ctx.saveDraft=async()=>{await save();if(ctx.draft.submission_started)ctx.page.state.title='用户刚修改的标题';};
 assert.equal((await publishBilibili(input,ctx)).state,'user_editing');
 assert.equal(submissions(ctx.page),0);
 assert.equal(ctx.draft.submission_started,undefined);
 assert.equal(ctx.draft.submission_started_at,undefined);
 assert.equal(ctx.draft.bilibili.submission_url,undefined);
 assert.equal(writes.at(-1).submission_started,undefined);
 assert.equal((await publishBilibili(input,ctx)).state,'user_editing');
 assert.equal(ctx.page.state.title,'用户刚修改的标题');
 assert.equal(submissions(ctx.page),0);
 // A later explicit retry succeeds only after the approved content is restored.
 ctx.saveDraft=save;ctx.page.state.title=input.title;ctx.page.publishSuccess=true;
 assert.equal((await publishBilibili(input,ctx)).state,'published');
 assert.equal(submissions(ctx.page),1);
});

test('a transient final submit disable releases the unused lock and retries after readiness returns',async()=>{
 const {ctx,input,writes}=await ready();const save=ctx.saveDraft;let disable=true;
 ctx.saveDraft=async()=>{await save();if(disable&&ctx.draft.submission_started){disable=false;ctx.page.state.submitEnabled=false;}};
 assert.equal((await publishBilibili(input,ctx)).state,'user_editing');
 assert.equal(submissions(ctx.page),0);assert.equal(ctx.draft.submission_started,undefined);
 assert.equal(writes.at(-1).submission_started,undefined);
 ctx.page.state.submitEnabled=true;ctx.page.publishSuccess=true;
 assert.equal((await publishBilibili(input,ctx)).state,'published');assert.equal(submissions(ctx.page),1);
});
test('a success that appears during preflight is verified without clearing its submission evidence',async()=>{
 for(const matched of [false,true]) {
  const {ctx,input,writes}=await ready();const save=ctx.saveDraft;
  ctx.saveDraft=async()=>{
   await save();
   if(ctx.draft.submission_started)Object.assign(ctx.page.state,{success:true,receiptSignature:'user-submission-receipt',
    receiptTitle:matched?input.title:'另一条稿件',resultLink:'https://www.bilibili.com/video/BV1234567890'});
  };
  assert.equal((await publishBilibili(input,ctx)).state,matched?'published':'uncertain');
  assert.equal(submissions(ctx.page),0);assert.equal(ctx.draft.submission_started,true);
  assert.equal(writes.at(-1).submission_started,true);
 }
});
class NativePage extends FakePage {
 constructor(){super({statement:'',hasStatement:false,editRevision:0,settingsSafe:true});}
 async setInputFiles(selector,files) {
  await super.setInputFiles(selector,files);
  if(selector===BILIBILI_SELECTORS.upload)Object.assign(this.state,{hasStatement:true,copyright:'',hasSource:false,category:'游戏',tags:['生活记录','记录','学习'],...this.nativeAfterUpload});
 }
 async evaluate(fn,arg){
  if(String(fn).includes('data-xpicks-bilibili-remove-tag')){this.removeTag=arg;return this.state.tags.includes(arg);}
  return super.evaluate(fn,arg);
 }
 async click(selector){
  if(selector===BILIBILI_SELECTORS.statement||selector===BILIBILI_SELECTORS.category){this.actions.push('click:'+selector);return;}
  if(selector==='[data-xpicks-bilibili-remove-tag=true]'){
   this.actions.push('remove-tag:'+this.removeTag);
   this.state.tags.splice(this.state.tags.indexOf(this.removeTag),1);this.afterMutation?.('remove-tag');return;
  }
  await super.click(selector);
  if(['含AI生成内容','内容为转载'].includes(this.pending)){
   this.state.statement=this.pending;this.state.aiDeclared=this.pending==='含AI生成内容';
   this.state.copyright=this.pending==='内容为转载'?'repost':'';
  }
  if(['游戏','人工智能','科技数码'].includes(this.pending))this.state.category=this.pending;
 }
}
const nativeData=()=>({...data(),text:data().text+'\n\n素材来源：'+data().source_url});
test('modern native statement flow replaces automatic tags with exactly the approved tags',async()=>{
 const page=new NativePage(),input=nativeData(),{ctx}=context(page);
 assert.equal((await prepareBilibili(input,ctx)).state,'ready');
 assert.equal(page.state.statement,'内容为转载');assert.equal(page.state.hasSource,false);
 assert.deepEqual(page.state.tags,input.tags);
 assert.deepEqual(page.actions.filter(v=>v.startsWith('remove-tag:')),['remove-tag:生活记录','remove-tag:记录','remove-tag:学习']);
 assert.equal(submissions(page),0);
});
test('modern AI declaration keeps source and selects AI only when game tags are absent',async()=>{
 for(const [tags,category] of [[['图形开发'],'人工智能'],[['游戏开发'],'游戏']]){
  const input={...nativeData(),ai_generated:true,tags};const page=new NativePage(),{ctx}=context(page);
  assert.equal((await prepareBilibili(input,ctx)).state,'ready');
  assert.equal(page.state.category,category);assert.equal(page.state.statement,'含AI生成内容');
  assert.equal(page.state.copyright,'');assert.ok(page.state.text.includes(input.source_url));
 }
});
test('native metadata is preserved when a trusted edit happened during upload',async()=>{
 const page=new NativePage();page.nativeAfterUpload={editRevision:1,tags:['用户选择的标签']};
 const {ctx}=context(page);
 assert.equal((await prepareBilibili(nativeData(),ctx)).state,'user_editing');
 assert.deepEqual(page.state.tags,['用户选择的标签']);
 assert.equal(page.actions.some(v=>v.startsWith('fill:')||v.startsWith('remove-tag:')),false);
});
test('concurrent native user changes are not overwritten while removing auto tags',async()=>{
 const page=new NativePage();page.afterMutation=stage=>{if(stage==='remove-tag')page.state.title='用户输入的新标题';};
 const {ctx}=context(page);
 assert.equal((await prepareBilibili(nativeData(),ctx)).state,'user_editing');
 assert.equal(page.state.title,'用户输入的新标题');assert.equal(submissions(page),0);
});
test('native statement workflow refuses source-less sharing copy before claiming it is ready',async()=>{
 const page=new NativePage(),{ctx}=context(page);
 assert.equal((await prepareBilibili(data(),ctx)).state,'error');
 assert.equal(submissions(page),0);
});

test('derived dual-ratio cover requires matching source, checksum and PNG dimensions',()=>{
 const source=path.join(dir,'source.png'),derived=path.join(dir,'safe-cover.png');
 fs.writeFileSync(source,Buffer.from('iVBORw0KGgoAAAANSUhEUgAAABAAAAAMCAIAAADkharWAAAAD0lEQVR4nGNgGAWjgDoAAAJMAAF39xgkAAAAAElFTkSuQmCC','base64'));fs.copyFileSync(source,derived);
 const sha=file=>crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
 const manifest={kind:'bilibili-shared-4x3-16x9-v1',source_sha256:sha(source),sha256:sha(derived),width:16,height:12};
 const input={...data(),cover_file:source,cover_file_horizontal:derived,cover_layout:manifest};
 const approved=validateBilibiliInput(input);
 assert.deepEqual(approved.cover_layout,manifest);
 for(const patch of [{kind:'unknown'},{width:32},{height:16},{sha256:'a'.repeat(64)},{source_sha256:'b'.repeat(64)}]){
  assert.throws(()=>validateBilibiliInput({...input,cover_layout:{...manifest,...patch}}),/封面校验/);
 }
 fs.appendFileSync(derived,'changed bytes');
 assert.throws(()=>validateBilibiliInput(input),/封面校验/);
});
test('saved native cover reads the actual background image without adopting its add icon',async()=>{
 const html=markup('uploaded').replace(/<div class="cover-main">[\s\S]*?<\/div><\/div><\/div><\/div>/,
  '<div class="cover-main"><div class="cover-slot"><div class="cover-img" style="background-image:url(https://archive.biliimg.com/bfs/archive/example.jpg)">封面设置</div></div></div>');
 const {state}=await inspectMarkup(html);
 assert.match(state.coverSignature,/archive\.biliimg\.com/);
});

test('requests without derived cover retain the exact pre-upgrade request fingerprint',()=>{
 const input=data(),stat=fs.statSync(input.media_file);
 const legacy=crypto.createHash('sha256').update(JSON.stringify([input.draft_key,input.title,input.text,input.tags,input.source_url,input.media_file,stat.size,stat.mtimeMs,'',false])).digest('hex');
 assert.equal(validateBilibiliInput(input).request_hash,legacy);
});
test('adding derived cover can only upgrade an exact owned unmodified pre-cover request',async()=>{
 const source=path.join(dir,'upgrade-source.png'),derived=path.join(dir,'upgrade-safe.png');
 fs.writeFileSync(source,Buffer.from('iVBORw0KGgoAAAANSUhEUgAAABAAAAAMCAIAAADkharWAAAAD0lEQVR4nGNgGAWjgDoAAAJMAAF39xgkAAAAAElFTkSuQmCC','base64'));fs.copyFileSync(source,derived);
 const sha=file=>crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
 const original={...data(),cover_file:source},upgrade={...original,cover_file_horizontal:derived,
  cover_layout:{kind:'bilibili-shared-4x3-16x9-v1',source_sha256:sha(source),sha256:sha(derived),width:16,height:12}};
 for(const mutation of [null,'token','copy','cover_done','cover_in_progress','modal','started','old-hash']) {
  const {ctx}=await ready(original);ctx.draft.ready=false;delete ctx.draft.bilibili.cover_done;
  const oldHash=ctx.draft.bilibili.request_hash;
  if(mutation==='token')ctx.page.state.token='different';
  if(mutation==='copy')ctx.page.state.text='用户修改';
  if(mutation==='cover_done')ctx.draft.bilibili.cover_done=true;
  if(mutation==='cover_in_progress')ctx.draft.bilibili.cover_in_progress=true;
  if(mutation==='modal')ctx.page.state.coverOpen=true;
  if(mutation==='started')ctx.draft.submission_started=true;
  if(mutation==='old-hash')ctx.draft.bilibili.request_hash='mismatch';
  ctx.page.actions=[];
  await prepareBilibili(upgrade,ctx);
  assert.equal(ctx.draft.bilibili.request_hash,mutation==='old-hash'?'mismatch':mutation?oldHash:validateBilibiliInput(upgrade).request_hash,mutation||'safe upgrade');
  assert.equal(submissions(ctx.page),0);
 }
});

test('completed paste with clipboard-restoration failure is acknowledged without a second paste',async()=>{
 const page=new NativePage(),evaluate=page.evaluate.bind(page);
 page.evaluate=async(fn,arg)=>String(fn).includes("tagName==='TEXTAREA'")?false:evaluate(fn,arg);
 page.keyboard.insertText=async(text)=>{page.actions.push('paste');page.state.text=text;
  throw new Error('The paste completed, but ego-browser could not restore the clipboard. Do not retry the paste.');};
 const {ctx}=context(page),input=nativeData();
 assert.equal((await prepareBilibili(input,ctx)).state,'ready');
 assert.equal(page.actions.filter(v=>v==='paste').length,1);
 assert.equal(ctx.draft.bilibili.pending_operation,undefined);
 assert.equal(ctx.draft.bilibili.body_done,true);
 assert.equal((await prepareBilibili(input,ctx)).state,'ready');
 assert.equal(page.actions.filter(v=>v==='paste').length,1);
});
test('native asynchronous field commits are awaited without repeating their action',async()=>{
 for(const field of ['title','text','tags','statement','category']){
  const page=new NativePage(),input={...nativeData(),tags:['图形开发'],ai_generated:true};
  const fill=page.fill.bind(page),press=page.press.bind(page),click=page.click.bind(page);
  const defer=async(action)=>{const before=structuredClone(page.state[field]);await action();const after=structuredClone(page.state[field]);
   if(JSON.stringify(before)!==JSON.stringify(after)){page.state[field]=before;setTimeout(()=>{page.state[field]=after;},100);}};
  if(field==='title'||field==='text')page.fill=async(selector,value)=>defer(()=>fill(selector,value));
  if(field==='tags')page.press=async(selector,key)=>defer(()=>press(selector,key));
  if(field==='statement'||field==='category')page.click=async(selector)=>defer(()=>click(selector));
  const {ctx}=context(page);assert.equal((await prepareBilibili(input,ctx)).state,'ready',field);
  assert.equal(ctx.draft.bilibili.pending_operation,undefined,field);
 }
});
test('a pending exact completed operation resumes read-only, while unrelated edits remain protected',async()=>{
 for(const foreign of [false,true]){
  const {ctx,input}=await ready();ctx.draft.ready=false;ctx.draft.bilibili.body_done=false;
  ctx.draft.bilibili.last.text='';
  ctx.draft.bilibili.pending_operation={key:'body',token:ctx.draft.token,request_hash:ctx.draft.bilibili.request_hash,
   before:structuredClone(ctx.draft.bilibili.last),allow:['text'],expected:{text:input.text},complete:{body_done:true}};
  if(foreign)ctx.page.state.coverSignature='user-replaced-cover';
  ctx.page.actions=[];
  const result=await prepareBilibili(input,ctx);
  assert.equal(result.state,foreign?'user_editing':'ready');
  assert.deepEqual(ctx.page.actions,[]);
  assert.equal(ctx.draft.bilibili.body_done,!foreign);
 }
});
test('legacy interrupted paste can be acknowledged only as the exact approved body on the same draft',async()=>{
 for(const changed of [null,'text','token','settingsSignature']){
  const {ctx,input}=await ready();ctx.draft.ready=false;ctx.draft.bilibili.body_done=false;ctx.draft.bilibili.last.text='';
  if(changed)ctx.page.state[changed]='user-change';
  ctx.page.actions=[];
  assert.equal((await prepareBilibili(input,ctx)).state,changed?'user_editing':'ready');
  assert.deepEqual(ctx.page.actions,[]);
 }
});

function nativeCoverData() {
 const source=path.join(dir,'native-source.png'),derived=path.join(dir,'native-cover.png');
 fs.writeFileSync(source,Buffer.from('iVBORw0KGgoAAAANSUhEUgAAABAAAAAMCAIAAADkharWAAAAD0lEQVR4nGNgGAWjgDoAAAJMAAF39xgkAAAAAElFTkSuQmCC','base64'));fs.copyFileSync(source,derived);
 const sha=file=>crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
 return {...nativeData(),cover_file:source,cover_file_horizontal:derived,
  cover_layout:{kind:'bilibili-shared-4x3-16x9-v1',source_sha256:sha(source),sha256:sha(derived),width:16,height:12}};
}
class NativeCoverPage extends NativePage {
 constructor(){super();this.preview=['before-a','before-b'];this.coverUploads=0;this.coverSaves=0;this.coverOpens=0;}
 async evaluate(fn,arg){
  const source=String(fn);
  if(source.includes('const canvases=')&&source.includes('Promise.all'))return [...this.preview];
  if(source.includes('window.__xpicksBilibiliCoverSave')&&arg?.previews){this.coverReceipt={...arg};return true;}
  if(source.includes('const item=window.__xpicksBilibiliCoverSave'))return this.coverReceipt?structuredClone(this.coverReceipt):null;
  return super.evaluate(fn,arg);
 }
 async setInputFiles(selector,files){
  if(selector===BILIBILI_SELECTORS.coverFile){this.actions.push('native-cover-upload');this.coverUploads++;
   this.preview=['verified-a','verified-b'];this.state.userCoverSelected=true;return;}
  return super.setInputFiles(selector,files);
 }
 async click(selector){
  if(selector==='.cover-editor .button.submit'){
   this.actions.push('native-cover-save');this.coverSaves++;
   this.state.coverSignature='saved-cover-signature';this.state.coverReady=true;this.state.coverOpen=false;
   Object.assign(this.coverReceipt,{saved_signature:this.state.coverSignature,observed_at:Date.now()});
   if(this.failAfterSave)throw new Error('native save result interrupted');
   return;
  }
  if(selector==='[data-xpicks-bilibili-choice="true"]'&&['封面设置','添加封面'].includes(this.pending)){
   this.coverOpens++;if(this.failOpening){this.failOpening=false;throw new Error('opening was interrupted');}
   this.actions.push('native-cover-open');this.state.coverOpen=true;return;
  }
  return super.click(selector);
 }
}
test('native cover inspection uses the same main background as the save observer, not a decorative image',async()=>{
 const html=markup('uploaded').replace(/<div class="cover-main">[\s\S]*?<article class="vu-only-self/,
   '<div class="cover-main"><img src="https://example.invalid/tool.png"><div class="cover-img" style="background-image:url(https://archive.biliimg.com/bfs/archive/primary.jpg)"></div></div><article class="vu-only-self');
 const {state}=await inspectMarkup(html);
 assert.match(state.coverSignature,/archive\.biliimg\.com\/bfs\/archive\/primary\.jpg/);
});
test('an interrupted cover save never adopts another file or user changes in the original editor',async()=>{
 for(const change of [{coverSignature:'other-cover'},{title:'自己写的标题'},{settingsSignature:'private'},
    {mediaSignature:'other-video'},{tags:['自己选择的标签']},{text:'自己的文案'},{coverOpen:true}]) {
  const page=new NativeCoverPage();page.failAfterSave=true;
  const {ctx}=context(page),input=nativeCoverData();
  await prepareBilibili(input,ctx);Object.assign(page.state,change);
  assert.equal((await prepareBilibili(input,ctx)).state,'user_editing');
  assert.equal(page.coverSaves,1);assert.equal(page.coverUploads,1);assert.equal(submissions(page),0);
  assert.notEqual(ctx.draft.bilibili.cover_done,true);
 }
});
for (const interrupted of [false,true]) {
 test('native cover confirmation keeps the current valid partition and submits once '+(interrupted?'on recovery':'in the same run'),async()=>{
  const page=new NativeCoverPage(),{ctx}=context(page),input=nativeCoverData();
  page.failAfterSave=interrupted;page.publishSuccess=true;
  page.nativeAfterUpload={coverSignature:'',coverReady:false};
  const click=page.click.bind(page);
  page.click=async selector=>{
   try {await click(selector);}
   finally {if(selector==='.cover-editor .button.submit')page.state.category='知识';}
  };
  if(interrupted){
   assert.equal((await prepareBilibili(input,ctx)).state,'user_editing');
   assert.equal(ctx.draft.bilibili.cover_operation.stage,'saving');
   ctx.draft=JSON.parse(JSON.stringify(ctx.draft));
  }
  assert.equal((await prepareBilibili(input,ctx)).state,'ready');
  assert.equal(ctx.draft.bilibili.last.category,'知识');
  assert.equal(page.state.category,'知识');
  assert.equal(page.actions.includes('click:'+BILIBILI_SELECTORS.category),false);
  assert.equal(page.coverSaves,1);assert.equal(page.coverUploads,1);assert.equal(submissions(page),0);
  assert.equal((await publishBilibili(input,ctx)).state,'published');
  assert.equal((await publishBilibili(input,ctx)).state,'published');
  assert.equal(submissions(page),1);
 });
}
test('a changed partition during cover save requires a matching receipt and an otherwise unchanged native draft',async()=>{
 for(const change of [{category:''},{category:'请选择分区'},{hasCategory:false},{hasStatement:false},
  {settingsSafe:false},{settingsSignature:'private'},{mediaSignature:'replaced'},{title:'用户改过的标题'},
  {coverSignature:'different'},{receiptMismatch:true}]) {
  const page=new NativeCoverPage();page.failAfterSave=true;
  const {ctx}=context(page),input=nativeCoverData();
  await prepareBilibili(input,ctx);
  Object.assign(page.state,{category:'知识'},change);
  if(change.receiptMismatch)page.coverReceipt.key='another-key';
  assert.equal((await prepareBilibili(input,ctx)).state,'user_editing');
  assert.equal(ctx.draft.bilibili.last.category,'游戏');
  assert.equal(page.coverSaves,1);assert.equal(page.coverUploads,1);
  assert.equal(page.actions.includes('click:'+BILIBILI_SELECTORS.category),false);
 }
});
test('changes after a recovered cover and partition checkpoint still block submission',async()=>{
 const page=new NativeCoverPage();page.failAfterSave=true;
 const {ctx}=context(page),input=nativeCoverData();
 await prepareBilibili(input,ctx);page.state.category='知识';
 assert.equal((await prepareBilibili(input,ctx)).state,'ready');
 page.state.category='生活';
 assert.equal((await publishBilibili(input,ctx)).state,'user_editing');
 assert.equal(submissions(page),0);assert.equal(page.state.category,'生活');
});
test('native cover saves only after verified preview and retains its bound save receipt',async()=>{
 const page=new NativeCoverPage(),{ctx}=context(page),input=nativeCoverData();
 assert.equal((await prepareBilibili(input,ctx)).state,'ready');
 assert.equal(page.coverUploads,1);assert.equal(page.coverSaves,1);
 assert.equal(ctx.draft.bilibili.cover_operation,undefined);
 assert.deepEqual(ctx.draft.bilibili.cover_receipt.previews,['verified-a','verified-b']);
 assert.equal((await prepareBilibili(input,ctx)).state,'ready');
 assert.equal(page.coverUploads,1);assert.equal(page.coverSaves,1);
});
test('interrupted native cover opening can resume only from its unchanged pre-open snapshot',async()=>{
 const page=new NativeCoverPage();page.failOpening=true;
 const {ctx}=context(page),input=nativeCoverData();
 assert.equal((await prepareBilibili(input,ctx)).state,'user_editing');
 assert.equal(ctx.draft.bilibili.cover_operation.stage,'opening');
 assert.equal(page.coverUploads,0);
 assert.equal((await prepareBilibili(input,ctx)).state,'ready');
 assert.equal(page.coverOpens,2);assert.equal(page.coverUploads,1);assert.equal(page.coverSaves,1);
});
test('a native cover save is reconciled read-only and never confirmed twice after an exception',async()=>{
 const page=new NativeCoverPage();page.failAfterSave=true;
 const {ctx}=context(page),input=nativeCoverData();
 assert.equal((await prepareBilibili(input,ctx)).state,'user_editing');
 assert.equal(ctx.draft.bilibili.cover_operation.stage,'saving');
 assert.equal(page.coverSaves,1);
 assert.equal((await prepareBilibili(input,ctx)).state,'ready');
 assert.equal(page.coverUploads,1);assert.equal(page.coverSaves,1);
});
test('mismatched native save receipt preserves the editor instead of repeating confirmation',async()=>{
 const page=new NativeCoverPage();page.failAfterSave=true;
 const {ctx}=context(page),input=nativeCoverData();
 await prepareBilibili(input,ctx);
 page.coverReceipt.previews=['other','preview'];
 assert.equal((await prepareBilibili(input,ctx)).state,'user_editing');
 assert.equal(page.coverUploads,1);assert.equal(page.coverSaves,1);
 assert.notEqual(ctx.draft.bilibili.cover_done,true);
});

test('recovery waits for the already saved native background image without another retry click',async()=>{
 const page=new NativeCoverPage();page.failAfterSave=true;
 const {ctx}=context(page),input=nativeCoverData();
 await prepareBilibili(input,ctx);page.state.coverReady=false;
 page.onWait=source=>{if(source.includes('__xpicksBilibiliCover'))page.state.coverReady=true;};
 assert.equal((await prepareBilibili(input,ctx)).state,'ready');
 assert.equal(page.coverUploads,1);assert.equal(page.coverSaves,1);
});

for(const phase of ['click','receipt wait','locked receipt read']) {
 test('native control interruption during '+phase+' remains structured after the Bilibili submit lock',async()=>{
  const {ctx,input}=await ready(),failure=new Error('Browser permission prompt requires user action.');
  if(phase==='click')ctx.page.beforeSubmit=()=>{throw failure;};
  if(phase==='receipt wait')ctx.page.onWait=src=>{if(src.includes('投稿成功'))throw failure;};
  if(phase==='locked receipt read') {
   assert.equal((await publishBilibili(input,ctx)).state,'uncertain');
   const evaluate=ctx.page.evaluate.bind(ctx.page);
   ctx.page.evaluate=async(fn,arg)=>{if(String(fn).includes('const categoryNode'))throw failure;return evaluate(fn,arg);};
  }
  const outcome=await publishBilibili(input,ctx);
  assert.equal(outcome.state,'uncertain');assert.equal(outcome.workspace_blocked,true);assert.equal(outcome.control_required,true);
  assert.equal(ctx.draft.submission_started,true);assert.equal(ctx.draft.published,undefined);assert.equal(submissions(ctx.page),1);
  assert.equal((await publishBilibili(input,ctx)).state,'uncertain');assert.equal(submissions(ctx.page),1);
 });
}
test('native permission interruption during Bilibili upload wait stops before mutating the draft',async()=>{
 const {ctx}=context();
 ctx.page.onWait=src=>{if(src.includes('上传完成'))throw new Error('EGO_USER_CONTROL: control lost');};
 const outcome=await prepareBilibili(data(),ctx);
 assert.equal(outcome.workspace_blocked,true);assert.equal(outcome.control_required,true);
 assert.equal(ctx.page.actions.includes('paste'),false);assert.equal(ctx.draft.submission_started,undefined);
});
test('platform verification and ordinary Bilibili submit errors remain local uncertainties',async()=>{
 for(const message of ['安全验证需要完成','receipt interrupted','media upload permission denied']) {
  const {ctx,input}=await ready();ctx.page.beforeSubmit=()=>{throw new Error(message);};
  const outcome=await publishBilibili(input,ctx);
  assert.equal(outcome.state,'uncertain');assert.equal(outcome.workspace_blocked,undefined);assert.equal(outcome.control_required,undefined);
  assert.equal(ctx.draft.submission_started,true);assert.equal(submissions(ctx.page),1);
 }
});

test('modern link-free approved copy preserves native repost declaration without adding an unapproved URL',async()=>{
 const page=new NativePage(),input={...data(),source_in_caption:false},{ctx}=context(page);
 const result=await prepareBilibili(input,ctx);
 assert.equal(result.state,'ready',result.message);
 assert.equal(page.state.statement,'内容为转载');
 assert.equal(page.state.text,input.text);
 assert.equal(page.state.text.includes(input.source_url),false);
 assert.equal(submissions(page),0);
});

test('actual Bilibili initial default 内容无需标注 is safely replaced by the approved statement',async()=>{
 for(const ai of [false,true]){
  const page=new NativePage(),input={...nativeData(),ai_generated:ai},{ctx}=context(page);
  page.nativeAfterUpload={statement:'内容无需标注',copyright:''};
  const result=await prepareBilibili(input,ctx);
  assert.equal(result.state,'ready',result.message);
  assert.equal(page.state.statement,ai?'含AI生成内容':'内容为转载');
  assert.equal(submissions(page),0);
 }
 const page=new NativePage(),{ctx}=context(page);
 page.nativeAfterUpload={statement:'内容无需标注',copyright:'',editRevision:1};
 assert.equal((await prepareBilibili(nativeData(),ctx)).state,'user_editing');
 assert.equal(submissions(page),0);
});

test('Bilibili waits for both native cover canvases instead of rejecting an initializing dialog',async()=>{
 const page=new NativeCoverPage(),{ctx}=context(page);
 const click=page.click.bind(page);
 page.click=async selector=>{
  await click(selector);
  if(selector==='[data-xpicks-bilibili-choice="true"]'&&['封面设置','添加封面'].includes(page.pending))page.preview=[];
 };
 const wait=page.waitForFunction.bind(page);
 page.waitForFunction=async(fn,arg,options)=>{
  if(String(fn).includes('return canvases.length===2'))page.preview=['before-a','before-b'];
  return wait(fn,arg,options);
 };
 const result=await prepareBilibili(nativeCoverData(),ctx);
 assert.equal(result.state,'ready',result.message);
 assert.equal(page.coverUploads,1);assert.equal(page.coverSaves,1);assert.equal(submissions(page),0);
});


// Regression from the live Riot draft: after opening the declaration dropdown,
// the automatic category changes and selecting repost removes only watermark.
test('late native category and repost-only watermark removal resume the original upload',async()=>{
 const input=nativeData(),page=new NativePage();
 const oldSettings=JSON.stringify([[],[false],['公开可见'],[['添加水印','开启',true],['互动管理','关闭评论',false]]]);
 const nextSettings=JSON.stringify([[],[false],['公开可见'],[['互动管理','关闭评论',false]]]);
 page.nativeAfterUpload={settingsSignature:oldSettings};
 const click=page.click.bind(page);
 page.click=async selector=>{
  if(selector===BILIBILI_SELECTORS.statement){
   page.state.statementOptions=['内容为转载','含AI生成内容'];
   page.state.category='动画';page.state.editRevision=1;
  }
  await click(selector);
  if(page.state.statement==='内容为转载'&&selector.includes('bilibili-choice')){
   page.state.statementOptions=[];page.state.settingsSignature=nextSettings;page.state.hasSource=true;page.state.editRevision=2;
  }
 };
 const {ctx}=context(page);
 const out=await prepareBilibili(input,ctx);
 assert.equal(out.state,'ready',out.message);
 assert.equal(page.state.title,input.title);
 assert.equal(page.state.source,input.source_url);
 assert.deepEqual(page.state.tags,input.tags);
 assert.equal(page.actions.filter(x=>x==='upload:'+BILIBILI_SELECTORS.upload).length,1);
 assert.equal(submissions(page),0);
});
test('a changed user setting is not treated as the native repost watermark removal',async()=>{
 const page=new NativePage(),input=nativeData();
 page.nativeAfterUpload={settingsSignature:JSON.stringify([[],[false],['公开可见'],[['添加水印','开启',true],['互动管理','关闭评论',false]]])};
 const click=page.click.bind(page);
 page.click=async selector=>{
  await click(selector);
  if(page.state.statement==='内容为转载'&&selector.includes('bilibili-choice')){
   page.state.hasSource=true;
   page.state.settingsSignature=JSON.stringify([[],[false],['公开可见'],[['互动管理','关闭评论',true]]]);
  }
 };
 const {ctx}=context(page);
 assert.equal((await prepareBilibili(input,ctx)).state,'user_editing');
 assert.equal(submissions(page),0);
 assert.equal(page.actions.some(x=>x==='fill:'+BILIBILI_SELECTORS.title),false);
});
