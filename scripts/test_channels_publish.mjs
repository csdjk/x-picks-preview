import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {deflateSync,inflateSync} from 'node:zlib';
import crypto from 'node:crypto';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
import {prepareChannels,publishChannels,validateChannelsInput,inspectChannels,inspectChannelsCover,clickChannels,CHANNELS_ENTRY_URL,CHANNELS_SELECTORS} from './channels_publish.mjs';
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'xpicks-channels-'));
const media=path.join(dir,'sample.mp4'),cover=path.join(dir,'sample.jpg');
fs.writeFileSync(media,'video fixture');fs.writeFileSync(cover,'image fixture');
test.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
const data=()=>({title:'把石头捶成圆球',text:'把石头捶圆，竟然能做成游戏！\n\n转一圈又看见个凸角。',tags:['独立游戏','游戏开发'],
  media_file:media,cover_file:cover,mime:'video/mp4',source_url:'https://x.com/pokapokagames/status/2129893851510829130',
  source_author:'@pokapokagames',original:false,draft_key:'edition/event',confirm_publish:true});
const image=(signature,loaded=true)=>({signature,loaded});
class FakePage {
  constructor(overrides={}) {
    this.state={url:CHANNELS_ENTRY_URL,isChannels:true,login:false,challenge:false,hasEntry:true,hasUpload:false,hasTitle:false,hasEditor:false,
      title:'',text:'',token:'',mediaPresent:false,mediaReady:false,mediaSignature:'empty',fileNames:[],uploadBusy:false,
      contentLabel:'',original:'unknown',schedule:'unknown',visibility:'unknown',settingsSignature:'before',
      covers:{landscape:image('',false),portrait:image('',false)},coverSignature:'empty',coverSlots:{landscape:false,portrait:false},
      coverOpen:false,cropOpen:false,coverDialogPreview:image('',false),blockedDialog:false,submitEnabled:false,errors:[],
      success:false,receiptTitle:'',receiptLink:'',receiptSignature:'',...overrides};
    this.actions=[];this.keyboard={insertText:async(text)=>{this.actions.push(['paste',text]);this.state.text=text;this.afterMutation?.('text');}};
  }
  async evaluate(fn,request) {
    if(!request?.mode)throw new Error('Unexpected DOM request');
    switch(request.mode) {
      case 'inspect':
        if(this.state.mediaReady&&this.state.covers.landscape.loaded&&this.state.covers.portrait.loaded&&this.state.errors[0]==='视频与默认封面仍在处理中')this.state.errors=[];
        return structuredClone(this.state);
      case 'token':this.state.token=request.token;return true;
      case 'choice':this.pending=request.text;return this.missingChoice!==request.text;
      case 'coverEntry':this.pendingSlot=request.slot;return !this.missingCoverEntry&&this.state.coverSlots[request.slot];
      case 'coverFile':return !this.missingCoverFile&&this.state.coverOpen;
      case 'coverConfirm':this.confirmCrop=!!request.crop;return !this.missingCoverConfirm;
      case 'coverDirect':return request.slot===this.state.coverRecommendationSlot&&!this.missingCoverDirect;
      case 'coverProof':return this.coverNoProof?null:structuredClone(this.nativeCoverProof||null);
      default:return true;
    }
  }
  async goto(url){this.actions.push(['goto',url]);this.state.url=url;this.state.isChannels=true;}
  async waitForFunction(fn,request){
    if(request?.mode==='waitInitialCovers'&&(this.uploadPending||this.state.initialCoversReady===false||!this.state.covers.landscape.loaded||!this.state.covers.portrait.loaded)) {
      if(this.failInitialCoverWait)throw new Error('EGO_USER_CONTROL: control is with user');
      this.state.errors=['视频与默认封面仍在处理中'];
    }
    return true;
  }
  async focus(selector){this.actions.push(['focus',selector]);}
  async fill(selector,value){this.actions.push(['fill',selector,value]);assert.equal(selector,CHANNELS_SELECTORS.title);this.state.title=value;this.afterMutation?.('title');}
  syncCover(){this.state.coverSignature=JSON.stringify(this.state.covers);}
  async setInputFiles(selector,files) {
    this.actions.push(['upload',selector,files]);
    this.beforeUpload?.(selector);
    if(this.uploadError)throw new Error(this.uploadError);
    if(selector===CHANNELS_SELECTORS.coverFile) {
      this.state.coverDialogPreview={...image('custom:'+this.pendingSlot),source:'data:image/jpeg;base64,'+fs.readFileSync(files[0]).toString('base64'),completeFrame:!this.coverClipped};
      if(this.needsCrop)this.state.cropOpen=true;
      const bytes=fs.readFileSync(files[0]);
      if(bytes.subarray(0,8).toString('hex')==='89504e470d0a1a0a') {
        const width=bytes.readUInt32BE(16),height=bytes.readUInt32BE(20),parts=[];
        for(let offset=8;offset+12<=bytes.length;){const length=bytes.readUInt32BE(offset);if(bytes.subarray(offset+4,offset+8).toString()==='IDAT')parts.push(bytes.subarray(offset+8,offset+8+length));offset+=length+12;}
        const raw=inflateSync(Buffer.concat(parts)),rgba=Buffer.alloc(width*height*4);
        for(let y=0;y<height;y++)raw.copy(rgba,y*width*4,y*(width*4+1)+1,(y+1)*(width*4+1));
        const info=fs.statSync(files[0]),file={name:path.basename(files[0]),size:info.size,lastModified:Math.trunc(info.mtimeMs)};
        this.nativeCoverProof={width,height,pixel_sha256:crypto.createHash('sha256').update(rgba).digest('hex'),
          completeFrame:!this.coverClipped,slot:this.pendingSlot,files:[file]};
        this.state.coverUploadFiles=[file];
      }
      return;
    }
    assert.equal(selector,CHANNELS_SELECTORS.upload);
    Object.assign(this.state,{title:path.basename(files[0],path.extname(files[0])),hasTitle:true,hasEditor:true,
      mediaPresent:true,mediaReady:!this.uploadPending,mediaSignature:'owned-video',fileNames:[path.basename(files[0])],
      uploadBusy:!!this.uploadPending,original:'no',schedule:'immediate',visibility:'public',settingsSignature:'public-immediate',
      submitEnabled:true,covers:{landscape:image('auto:landscape'),portrait:image('auto:portrait')},
      coverSlots:{landscape:true,portrait:true},...this.afterUpload});
    this.syncCover();
  }
  async click(selector) {
    this.actions.push(['click',selector]);this.beforeClick?.(selector);
    if(selector===CHANNELS_SELECTORS.entry){this.state.url=CHANNELS_ENTRY_URL+'/post/create';this.state.hasEntry=false;this.state.hasUpload=true;return;}
    if(selector===CHANNELS_SELECTORS.choice) {
      if(['含AI生成内容','内容为转载'].includes(this.pending)){this.state.contentLabel=this.pending;this.afterMutation?.('label');}
      return;
    }
    if(selector===CHANNELS_SELECTORS.coverEntry){
      if(this.recommendPortrait&&this.pendingSlot==='portrait'){
        this.state.coverRecommendationOpen=true;this.state.coverRecommendationSlot=this.wrongRecommendedSlot?'landscape':'portrait';return;
      }
      this.state.coverOpen=true;this.state.coverSlot=this.pendingSlot;this.state.coverDialogPreview=image('auto:'+this.pendingSlot);return;
    }
    if(selector===CHANNELS_SELECTORS.coverDirect){
      this.state.coverRecommendationOpen=false;this.state.coverRecommendationSlot='';
      this.state.coverOpen=true;this.state.coverSlot=this.pendingSlot;this.state.coverDialogPreview=image('auto:'+this.pendingSlot);return;
    }
    if(selector===CHANNELS_SELECTORS.coverConfirm) {
      if(this.confirmCrop){this.state.cropOpen=false;return;}
      if(this.coverSaveError)throw new Error('Cover save interrupted');
      this.state.coverOpen=false;
      if(!this.coverNoChange)this.state.covers[this.pendingSlot]=image('custom:'+this.pendingSlot);
      this.syncCover();return;
    }
    assert.equal(selector,CHANNELS_SELECTORS.publish);
    if(this.submitError)throw new Error('Receipt interrupted');
    if(this.successAfterClick) {
      Object.assign(this.state,{success:true,receiptTitle:this.receiptTitle??this.state.title,receiptSignature:'new-success',receiptLink:'https://channels.weixin.qq.com/platform/post/list'});
    }
    if(this.navigateWithoutReceipt){this.state.url=CHANNELS_ENTRY_URL;this.state.hasEditor=false;this.state.submitEnabled=false;}
  }
}
function context(page=new FakePage()) {
  const writes=[],ctx={page,draft:{},saveDraft:async()=>writes.push(structuredClone(ctx.draft))};
  return {ctx,writes};
}
async function ready(input=data(),page=new FakePage()) {
  const bundle=context(page),out=await prepareChannels(input,bundle.ctx);
  assert.equal(out.state,'ready',out.message);return {...bundle,input};
}
const submitted=page=>page.actions.filter(([name,selector])=>name==='click'&&selector===CHANNELS_SELECTORS.publish).length;
const uploads=page=>page.actions.filter(([name,selector])=>name==='upload'&&selector===CHANNELS_SELECTORS.upload).length;

test('validate short title, combined copy, attribution and media before opening a page',async()=>{
  const invalid=[{title:'短标题'},{title:'字'.repeat(17)},{title:'标题不能有标点！'},{title:'好看的🙂演示视频'},{text:'字'.repeat(1000)},
    {tags:['有 空格']},{tags:['a,b']},{tags:null},{source_url:''},{source_url:'javascript:alert(1)'},{source_url:'https://user:pass@example.com'},
    {original:true},{mime:'image/png'},{media_file:path.join(dir,'missing.mp4')},{cover_file:path.join(dir,'missing.jpg')}];
  for(const patch of invalid) {
    const {ctx}=context();assert.equal((await prepareChannels({...data(),...patch},ctx)).state,'error');
    assert.deepEqual(ctx.page.actions,[]);
  }
  assert.equal(validateChannelsInput({...data(),title:'这是六个汉字'}).title.length,6);
  assert.equal(validateChannelsInput({...data(),title:'字'.repeat(16)}).title.length,16);
});
test('body keeps one original source URL and includes topics in the 1000-unit budget',()=>{
  const source=data().source_url,withSource={...data(),text:'原作者演示\n\n'+source,tags:['AI','AI']};
  const value=validateChannelsInput(withSource);
  assert.equal(value.body.split(source).length-1,1);assert.ok(value.body.endsWith('#AI'));
  const suffix='\n\n素材来源：'+source+'\n\n#AI';
  assert.equal(validateChannelsInput({...data(),text:'字'.repeat(1000-suffix.length),tags:['AI']}).body.length,1000);
  assert.throws(()=>validateChannelsInput({...data(),text:'字'.repeat(1001-suffix.length),tags:['AI']}),/1000/);
});
test('home entry navigation prepares copy, truthful repost label and both custom covers without publishing',async()=>{
  const {ctx,writes}=await ready(data(),new FakePage({url:'about:blank',isChannels:false}));
  assert.deepEqual(ctx.page.actions[0],['goto',CHANNELS_ENTRY_URL]);
  assert.equal(uploads(ctx.page),1);assert.equal(submitted(ctx.page),0);
  const entry=ctx.page.actions.findIndex(([name,sel])=>name==='click'&&sel===CHANNELS_SELECTORS.entry);
  const upload=ctx.page.actions.findIndex(([name,sel])=>name==='upload'&&sel===CHANNELS_SELECTORS.upload);
  assert.ok(entry>=0&&entry<upload);
  assert.equal(ctx.page.state.contentLabel,'内容为转载');assert.equal(ctx.page.state.original,'no');
  assert.equal(ctx.page.state.text,validateChannelsInput(data()).body);
  assert.deepEqual(ctx.draft.channels.covers_done,{landscape:true,portrait:true});
  assert.ok(writes.some(d=>d.channels.upload_started&&!d.ready));
});
test('authentication and security prompts stop before uploads or field edits',async()=>{
  for(const [patch,expected] of [[{login:true},'login'],[{challenge:true},'user_editing'],[{blockedDialog:true},'user_editing'],[{isChannels:false},'user_editing']]) {
    const {ctx}=context(new FakePage(patch));assert.equal((await prepareChannels(data(),ctx)).state,expected);
    assert.deepEqual(ctx.page.actions,[]);
  }
});
test('existing drafts, media, declarations, restricted visibility and schedules are preserved',async()=>{
  for(const patch of [{title:'用户自己写的标题'},{text:'用户自己的正文'},{mediaPresent:true},{contentLabel:'内容为转载'},{original:'yes'},{schedule:'scheduled'},{visibility:'restricted'},{coverOpen:true}]) {
    const {ctx}=context(new FakePage(patch));assert.equal((await prepareChannels(data(),ctx)).state,'user_editing');
    assert.deepEqual(ctx.page.actions,[]);assert.equal(ctx.draft.channels,undefined);
  }
});
test('page-required settings must be known and safe; do not silently reset them',async()=>{
  for(const patch of [{original:'unknown'},{original:'yes'},{schedule:'unknown'},{schedule:'scheduled'},{visibility:'unknown'},{visibility:'restricted'}]) {
    const page=new FakePage();page.afterUpload=patch;const {ctx}=context(page);
    assert.equal((await prepareChannels(data(),ctx)).state,'user_editing');
    assert.equal(page.actions.filter(([name])=>name==='fill'||name==='paste').length,0);
    assert.equal(submitted(page),0);assert.equal(ctx.draft.ready,false);
  }
});
test('ready drafts replay without new uploads, edits or cover changes',async()=>{
  const {ctx,input}=await ready();ctx.page.actions=[];
  assert.equal((await prepareChannels(input,ctx)).state,'ready');assert.deepEqual(ctx.page.actions,[]);
});
test('an owned pending upload may finish without uploading again',async()=>{
  const page=new FakePage();page.uploadPending=true;const {ctx}=context(page),input=data();
  assert.equal((await prepareChannels(input,ctx)).state,'user_editing');assert.equal(uploads(page),1);
  page.uploadPending=false;page.state.mediaReady=true;page.state.uploadBusy=false;
  assert.equal((await prepareChannels(input,ctx)).state,'ready');assert.equal(uploads(page),1);
});
test('a removed or replaced pending upload is never silently uploaded again',async()=>{
  const page=new FakePage();page.uploadPending=true;const {ctx}=context(page),input=data();
  await prepareChannels(input,ctx);
  Object.assign(page.state,{mediaPresent:false,mediaReady:false,mediaSignature:'removed',fileNames:[],title:''});
  assert.equal((await prepareChannels(input,ctx)).state,'user_editing');assert.equal(uploads(page),1);
});
test('cleared copy, removed media, replaced covers and changed controls prevent publishing',async()=>{
  for(const patch of [{title:''},{text:''},{mediaSignature:'removed'},{coverSignature:'user-cover'},{contentLabel:''},
    {original:'yes'},{schedule:'scheduled'},{visibility:'restricted'},{settingsSignature:'other-control'},{token:''}]) {
    const {ctx,input}=await ready();Object.assign(ctx.page.state,patch);ctx.page.actions=[];
    assert.equal((await publishChannels(input,ctx)).state,'user_editing');
    assert.equal(submitted(ctx.page),0);assert.equal(ctx.draft.submission_started,undefined);
  }
});
test('request changes and replaced on-disk covers cannot overwrite an owned draft',async()=>{
  const {ctx,input}=await ready();ctx.page.actions=[];
  assert.equal((await prepareChannels({...input,title:'另一个游戏演示'},ctx)).state,'user_editing');
  assert.equal((await prepareChannels({...input,source_url:'https://example.com/original'},ctx)).state,'user_editing');
  fs.appendFileSync(cover,'changed');
  assert.equal((await prepareChannels(input,ctx)).state,'user_editing');assert.deepEqual(ctx.page.actions,[]);
});
test('concurrent user edits to another field during fill or label selection are preserved',async()=>{
  for(const stage of ['title','label']) {
    const page=new FakePage();page.afterMutation=field=>{if(field===stage){page.state.settingsSignature='user-setting';}};
    const {ctx}=context(page);
    assert.equal((await prepareChannels(data(),ctx)).state,'user_editing');assert.equal(submitted(page),0);
  }
});
test('AI videos use the AI label and never declare ownership',async()=>{
  const {ctx}=await ready({...data(),ai_generated:true});
  assert.equal(ctx.page.state.contentLabel,'含AI生成内容');assert.equal(ctx.page.state.original,'no');
  const page=new FakePage();page.missingChoice='含AI生成内容';const bundle=context(page);
  assert.equal((await prepareChannels({...data(),ai_generated:true},bundle.ctx)).state,'user_editing');assert.equal(submitted(page),0);
});
test('missing or unverifiable covers pause without claiming a custom cover was saved',async()=>{
  for(const flag of ['missingCoverEntry','missingCoverFile','missingCoverConfirm','coverNoChange','coverSaveError','coverClipped']) {
    const page=new FakePage();page[flag]=true;const {ctx}=context(page);
    assert.equal((await prepareChannels(data(),ctx)).state,'user_editing',flag);
    assert.equal(ctx.draft.ready,false);assert.equal(submitted(page),0);assert.ok(!ctx.draft.channels.covers_done?.landscape);
  }
  const {ctx}=context();assert.equal((await prepareChannels({...data(),cover_file:''},ctx)).state,'user_editing');
  assert.equal(ctx.draft.ready,false);
});
test('an unverified native crop is handed off without confirming or claiming a saved cover',async()=>{
  const page=new FakePage();page.needsCrop=true;const {ctx}=context(page);
  assert.equal((await prepareChannels(data(),ctx)).state,'user_editing');
  assert.equal(submitted(page),0);assert.equal(ctx.draft.ready,false);assert.equal(ctx.draft.channels.covers_done,undefined);
  assert.equal(page.actions.filter(([name,selector])=>name==='click'&&selector===CHANNELS_SELECTORS.coverConfirm).length,0);
});
test('permission interruption retains the existing space and never opens alternatives',async()=>{
  const page=new FakePage();page.uploadError='A browser permission prompt for notifications has appeared';
  const {ctx}=context(page);assert.equal((await prepareChannels(data(),ctx)).state,'user_editing');
  assert.equal(uploads(page),1);assert.equal(submitted(page),0);assert.equal(page.actions.filter(([name])=>name==='goto').length,0);
});
test('explicit confirmation is required before final submission',async()=>{
  const {ctx,input}=await ready();ctx.page.actions=[];
  assert.equal((await publishChannels({...input,confirm_publish:false},ctx)).state,'error');assert.deepEqual(ctx.page.actions,[]);
});
test('durable submission marker precedes exactly one native publish click',async()=>{
  const {ctx,writes,input}=await ready();ctx.page.successAfterClick=true;
  ctx.page.beforeClick=selector=>{if(selector===CHANNELS_SELECTORS.publish)assert.equal(writes.at(-1).submission_started,true);};
  assert.equal((await publishChannels(input,ctx)).state,'published');assert.equal(ctx.draft.published,true);assert.equal(submitted(ctx.page),1);
  assert.equal((await publishChannels(input,ctx)).state,'published');assert.equal(submitted(ctx.page),1);
});
test('a completed click is sufficient without a toast, including navigation and stale unrelated receipts',async()=>{
  for(const patch of [{},{navigateWithoutReceipt:true},{successAfterClick:true,receiptTitle:'其他作品的短标题'}]) {
    const {ctx,input,writes}=await ready();Object.assign(ctx.page,patch);
    const waits=[];
    ctx.page.waitForFunction=async(fn,request,options)=>{waits.push([request.mode,options.timeout]);};
    const outcome=await publishChannels(input,ctx);
    assert.equal(outcome.state,'published');assert.match(outcome.message,/已点击发表/);
    assert.deepEqual(waits,[['waitSubmitPrompt',600]]);
    assert.equal(ctx.draft.ready,false);assert.equal(writes.at(-1).published,true);
    assert.equal(new Date(ctx.draft.submission_clicked_at).toISOString(),ctx.draft.published_at);
    assert.equal(writes.at(-1).submission_clicked_at,ctx.draft.published_at);
    assert.equal((await publishChannels(input,ctx)).state,'published');
    assert.equal((await prepareChannels(input,ctx)).state,'published');assert.equal(submitted(ctx.page),1);
    assert.equal(ctx.page.actions.filter(([name])=>name==='goto').length,0);
  }
});
test('an interrupted click stays locked without a clicked timestamp',async()=>{
  const {ctx,input}=await ready();ctx.page.submitError=true;
  assert.equal((await publishChannels(input,ctx)).state,'uncertain');
  assert.equal(ctx.draft.submission_clicked_at,undefined);assert.equal(ctx.draft.published,undefined);
  assert.equal((await publishChannels(input,ctx)).state,'uncertain');
  assert.equal((await prepareChannels(input,ctx)).state,'uncertain');assert.equal(submitted(ctx.page),1);
});
test('terminal click remains successful even if the final checkpoint fails',async()=>{
  for(const fail of [async()=>false,async()=>{throw new Error('disk full');}]) {
    const {ctx,input,writes}=await ready(),save=ctx.saveDraft;
    ctx.saveDraft=()=>ctx.draft.published?fail():save();
    const outcome=await publishChannels(input,ctx);
    assert.equal(outcome.state,'published');assert.match(outcome.message,/未能保存/);
    assert.equal(writes.at(-1).submission_started,true);assert.equal(writes.at(-1).published,undefined);
    assert.equal((await publishChannels(input,ctx)).state,'published');assert.equal(submitted(ctx.page),1);
  }
});
test('post-click errors and login or verification prompts are not published',async()=>{
  for(const patch of [{errors:['发表失败']},{errors:['发表失败'],success:true},{login:true},{challenge:true},{blockedDialog:true,submitConfirmation:'blocked'}]) {
    const {ctx,input,writes}=await ready();
    ctx.page.beforeClick=()=>Object.assign(ctx.page.state,patch);
    const outcome=await publishChannels(input,ctx);
    assert.equal(outcome.state,patch.login?'login':patch.errors?'error':'user_editing');
    assert.equal(ctx.draft.published,undefined);assert.equal(ctx.draft.submission_clicked_at,undefined);
    assert.equal(writes.at(-1).submission_started,undefined);assert.equal(submitted(ctx.page),1);
  }
});
test('same-draft publish confirmation is clicked once and cannot loop or cross to an edited draft',async()=>{
  for(const mode of ['confirmed','edited','repeated','interrupted','rejected']) {
    const {ctx,input}=await ready(),page=ctx.page,click=page.click.bind(page);
    let confirms=0;
    page.waitForFunction=async(fn,request)=>{
      if(mode==='confirmed'&&request.mode==='waitAfterConfirm')Object.assign(page.state,{blockedDialog:false,submitConfirmation:''});
    };
    page.click=async selector=>{
      if(selector===CHANNELS_SELECTORS.publishConfirm) {
        confirms++;
        assert.equal(ctx.draft.published,undefined);
        if(mode==='interrupted')throw new Error('connection lost after dispatch');
        if(mode!=='repeated'&&mode!=='confirmed')Object.assign(page.state,{blockedDialog:false,submitConfirmation:''});
        if(mode==='rejected')page.state.errors=['发布失败'];
        return;
      }
      await click(selector);
      Object.assign(page.state,{blockedDialog:true,submitConfirmation:'确认发表'});
      if(mode==='edited')page.state.title='用户已编辑';
    };
    const outcome=await publishChannels(input,ctx);
    assert.equal(outcome.state,({confirmed:'published',edited:'user_editing',repeated:'user_editing',
      interrupted:'uncertain',rejected:'error'})[mode]);
    assert.equal(confirms,mode==='edited'?0:1);assert.equal(submitted(page),1);
    assert.equal(!!ctx.draft.submission_clicked_at,mode==='confirmed');
    if(mode==='interrupted'||mode==='confirmed') {
      await publishChannels(input,ctx);assert.equal(confirms,1);assert.equal(submitted(page),1);
    }
  }
});
test('failed arming and rollback writes retain the uncertainty lock without clicking',async()=>{
  for(const save of [async()=>{throw new Error('Disk full');},async()=>false]) {
    const {ctx,input}=await ready();ctx.saveDraft=save;
    assert.equal((await publishChannels(input,ctx)).state,'uncertain');assert.equal(submitted(ctx.page),0);
    assert.equal((await publishChannels(input,ctx)).state,'uncertain');assert.equal(submitted(ctx.page),0);
  }
});
test('edits and native blockers before clicking durably release only this invocation lock',async()=>{
  for(const patch of [{text:'用户刚修改的正文'},{title:'用户刚修改短标题'},{schedule:'scheduled'},
    {mediaReady:false},{submitEnabled:false},{blockedDialog:true},{token:'lost'}]) {
    const {ctx,input,writes}=await ready(),save=ctx.saveDraft,before=structuredClone(ctx.page.state);
    ctx.saveDraft=async()=>{const value=await save();Object.assign(ctx.page.state,patch);return value;};
    assert.equal((await publishChannels(input,ctx)).state,'user_editing');
    assert.equal(submitted(ctx.page),0);
    assert.equal(ctx.draft.submission_started,undefined);
    assert.equal(writes.at(-1).submission_started,undefined);
    // The page and approval snapshot are never overwritten by recovery.
    for(const [key,value] of Object.entries(patch))assert.deepEqual(ctx.page.state[key],value);
    ctx.saveDraft=save;ctx.page.state=before;ctx.page.successAfterClick=true;
    assert.equal((await publishChannels(input,ctx)).state,'published');
    assert.equal(submitted(ctx.page),1);
  }
});

test('a success appearing during final recheck is observed without unlocking or clicking again',async()=>{
  for(const receipt of ['matching','unrelated','unidentified','missing-signature']) {
    const {ctx,input,writes}=await ready(),save=ctx.saveDraft;
    ctx.saveDraft=async()=>{
      const value=await save();
      Object.assign(ctx.page.state,{success:true,receiptSignature:receipt==='missing-signature'?'':'concurrent-success',
        receiptTitle:receipt==='matching'?input.title:receipt==='unrelated'?'其他作品的短标题':''});
      return value;
    };
    const expected=receipt==='matching'?'published':'uncertain';
    assert.equal((await publishChannels(input,ctx)).state,expected);
    assert.equal(submitted(ctx.page),0);assert.equal(ctx.draft.submission_started,true);
    assert.equal(writes.at(-1).submission_started,true);
    assert.equal((await publishChannels(input,ctx)).state,expected);
    assert.equal((await prepareChannels(input,ctx)).state,expected);
    assert.equal(submitted(ctx.page),0);
  }
});

test('a transient arming write failure is rolled back before a later explicit publish can click',async()=>{
  for(const failure of ['throw','false']) {
    const {ctx,input,writes}=await ready(),save=ctx.saveDraft;let saves=0;
    ctx.saveDraft=async()=>{
      const value=await save();
      if(++saves===1){if(failure==='throw')throw new Error('Temporary disk failure');return false;}
      return value;
    };
    assert.equal((await publishChannels(input,ctx)).state,'error');
    assert.equal(submitted(ctx.page),0);assert.equal(saves,2);
    assert.equal(ctx.draft.submission_started,undefined);
    assert.equal(ctx.draft.submission_started_at,undefined);
    assert.equal(ctx.draft.channels.submission_url,undefined);
    assert.equal(writes.at(-1).submission_started,undefined);
    ctx.page.successAfterClick=true;
    assert.equal((await publishChannels(input,ctx)).state,'published');
    assert.equal(submitted(ctx.page),1);
  }
});

test('a failed rollback after final recheck keeps the persisted and in-memory lock',async()=>{
  const {ctx,input,writes}=await ready(),save=ctx.saveDraft;let saves=0;
  ctx.saveDraft=async()=>{
    if(++saves>1)return false;
    const value=await save();ctx.page.state.submitEnabled=false;return value;
  };
  assert.equal((await publishChannels(input,ctx)).state,'uncertain');
  assert.equal(submitted(ctx.page),0);assert.equal(saves,2);
  assert.equal(ctx.draft.submission_started,true);assert.equal(writes.at(-1).submission_started,true);
  ctx.saveDraft=save;ctx.page.state.submitEnabled=true;ctx.page.successAfterClick=true;
  assert.equal((await publishChannels(input,ctx)).state,'uncertain');
  assert.equal(submitted(ctx.page),0);
});

test('a pre-click inspection interruption releases the new lock and preserves workspace handoff',async()=>{
  const {ctx,input,writes}=await ready(),evaluate=ctx.page.evaluate.bind(ctx.page);let inspections=0;
  ctx.page.evaluate=async(fn,request)=>{
    if(request?.mode==='inspect'&&++inspections===2)throw new Error('EGO_USER_CONTROL: control is with user');
    return evaluate(fn,request);
  };
  const out=await publishChannels(input,ctx);
  assert.equal(out.state,'user_editing');assert.equal(out.workspace_blocked,true);assert.equal(out.control_required,true);
  assert.equal(submitted(ctx.page),0);assert.equal(ctx.draft.submission_started,undefined);
  assert.equal(writes.at(-1).submission_started,undefined);
  ctx.page.evaluate=evaluate;ctx.page.successAfterClick=true;
  assert.equal((await publishChannels(input,ctx)).state,'published');assert.equal(submitted(ctx.page),1);
});
test('stale success, disabled buttons, busy processing or open dialogs cannot submit',async()=>{
  for(const patch of [{success:true,receiptSignature:'old'},{submitEnabled:false},{uploadBusy:true},{mediaReady:false},{coverOpen:true},{cropOpen:true},{errors:['上传失败']}]) {
    const {ctx,input}=await ready();Object.assign(ctx.page.state,patch);
    assert.equal((await publishChannels(input,ctx)).state,'user_editing');assert.equal(submitted(ctx.page),0);
  }
});
test('later matching receipt resolves an uncertain job without another submission',async()=>{
  const {ctx,input}=await ready();ctx.page.submitError=true;
  assert.equal((await publishChannels(input,ctx)).state,'uncertain');
  Object.assign(ctx.page.state,{success:true,receiptTitle:input.title,receiptSignature:'later-success',receiptLink:'https://channels.weixin.qq.com/platform/post/list'});
  assert.equal((await publishChannels(input,ctx)).state,'published');assert.equal(submitted(ctx.page),1);
});

test('a preassigned random job token is claimed only on a fresh empty page',async()=>{
  const {ctx}=context();ctx.draft.token='preassigned-random-job-token';
  assert.equal((await prepareChannels(data(),ctx)).state,'ready');
  assert.equal(ctx.page.state.token,'preassigned-random-job-token');
});

// Run the actual rendered-DOM parser, independently of the adapter's FakePage.
// linkedom is the existing test-only dependency shared with the UI DOM tests.
const domRequire=createRequire(import.meta.url);
const {parseHTML}=domRequire(process.env.X_PICKS_DOM_TEST_MODULE||
  fileURLToPath(new URL('../../Temp/x-picks-ui-dom-test/node_modules/linkedom',import.meta.url)));
async function inspectMarkup(html,options={}) {
  const {window}=parseHTML('<html><body>'+(options.shadow?'<wujie-app></wujie-app>':html)+'</body></html>');
  if(options.shadow)window.document.querySelector('wujie-app').attachShadow({mode:'open'}).innerHTML=html;
  const style=el=>({display:el.hasAttribute('hidden')?'none':el.style.display||'block',
    visibility:el.style.visibility||'visible',objectFit:'contain',clipPath:'none',transform:'none',
    overflow:'visible',overflowX:'visible',overflowY:'visible'});
  window.getComputedStyle=style;window.innerWidth=1280;window.innerHeight=900;
  window.HTMLElement.prototype.getBoundingClientRect=function(){
    let hidden=false;for(let el=this;el;el=el.parentElement)if(el.hasAttribute('hidden')||el.style.display==='none')hidden=true;
    return {width:hidden?0:100,height:hidden?0:30,left:0,top:0,right:100,bottom:30};
  };
  const roots=[window.document,...[...window.document.querySelectorAll('*')].map(el=>el.shadowRoot).filter(Boolean)];
  for(const root of roots) {
    for(const input of root.querySelectorAll('input'))input.checked=input.hasAttribute('checked');
    for(const img of root.querySelectorAll('img'))Object.assign(img,{complete:true,naturalWidth:320,naturalHeight:240});
    for(const video of root.querySelectorAll('video'))Object.assign(video,{src:video.getAttribute('src')||'',currentSrc:video.getAttribute('src')||'',readyState:4,videoWidth:Number(video.getAttribute('data-width')||1920),videoHeight:Number(video.getAttribute('data-height')||1080)});
  }
  const values={window,document:window.document,getComputedStyle:style,
    location:new URL(options.url||'https://channels.weixin.qq.com/platform/post/create')};
  const previous=Object.fromEntries(Object.keys(values).map(key=>[key,Object.getOwnPropertyDescriptor(globalThis,key)]));
  for(const [key,value] of Object.entries(values))Object.defineProperty(globalThis,key,{value,writable:true,configurable:true});
  try {const page={evaluate:async(fn,arg)=>fn(arg)};return options.run?await options.run(page,window):await inspectChannels(page);}
  finally {for(const [key,descriptor] of Object.entries(previous)){
    if(descriptor)Object.defineProperty(globalThis,key,descriptor);else delete globalThis[key];
  }}
}
test('rendered native 不定时 radio means immediate publishing, never scheduled',async()=>{
  const state=await inspectMarkup('<label><input type="radio" name="schedule" checked>不定时</label><label><input type="radio" name="schedule">定时</label>');
  assert.equal(state.schedule,'immediate');
  assert.deepEqual(JSON.parse(state.settingsSignature)[3],[['schedule',true],['schedule',false]]);
});
test('rendered selected schedule or explicit date remains scheduled',async()=>{
  for(const html of [
    '<label><input type="radio" name="schedule">不定时</label><label><input type="radio" name="schedule" checked>定时</label>',
    '<label><input type="radio" checked>不定时</label><input placeholder="请选择时间" value="2026-12-11 18:00">',
    '<label><input type="radio" checked>定时发表</label>',
  ])assert.equal((await inspectMarkup(html)).schedule,'scheduled');
});
test('rendered immediate variants are exact and unselected radios stay unknown',async()=>{
  for(const label of ['立即发表','立即发布','立即发送']) {
    assert.equal((await inspectMarkup('<label><input type="radio" checked>'+label+'</label>')).schedule,'immediate');
  }
  for(const html of [
    '<label><input type="radio">不定时</label><label><input type="radio">定时</label>',
    '<label><input type="checkbox" checked>接收定时提醒</label>',
    '<div hidden><label><input type="radio" checked>定时</label></div>',
  ])assert.equal((await inspectMarkup(html)).schedule,'unknown');
});
test('an actual unchecked schedule checkbox can express immediate mode',async()=>{
  assert.equal((await inspectMarkup('<label><input type="checkbox">定时发表</label>')).schedule,'immediate');
  assert.equal((await inspectMarkup('<label><input type="checkbox" checked>定时发表</label>')).schedule,'scheduled');
});

function nativeComposer(extra='') {
  // Reduced from the live 2026-12-10 shadow DOM; media and account data removed.
  return '<div class="post-create-wrap"><div class="post-edit-wrap material-edit-wrap"><div class="form">'+
    '<div class="form-item"><div class="label">封面预览</div><div class="cover-preview-wrap">'+
    '<div class="vertical-cover-wrap"><img src="https://example.invalid/portrait.jpg"></div>'+
    '<div class="horizon-cover-wrap"><img src="https://example.invalid/share.jpg"></div></div></div>'+
    '<div class="form-item"><div class="label">视频描述</div><div class="post-desc-box">'+
    '<div class="input-editor" contenteditable="" data-placeholder="添加描述"><p>第一行</p><p><br></p><p>第二行<br>第三行</p></div></div></div>'+
    '<div class="form-item"><div class="label"><span>短标题</span></div><input placeholder="填写短标题有机会获得更多流量"></div>'+
    '<div class="form-item"><div class="label">位置</div><div class="position-display"><span class="location-name">示例城市</span></div></div>'+
    '<div class="post-time-wrap"><div class="form-item"><div class="label">定时发表</div>'+
    '<label><input type="radio" checked>不定时</label><label><input type="radio">定时</label></div></div>'+
    '<div class="form-item post-with-mark-tag"><div class="label"><span>视频标注</span></div>'+
    '<div class="mark-tag-select"><div class="select-display"><span>含AI生成内容</span></div></div></div>'+
    extra+'<div class="form-btns"><button>保存草稿</button><button>发表</button></div></div>'+
    '<video src="blob:https://channels.weixin.qq.com/fixture-video"></video></div></div>';
}
test('only a single unambiguous publish confirmation can be marked inside the shadow composer',async()=>{
  for(const [content,want] of [
    ['是否发表该视频？<button>取消</button><button>确认发表</button>','确认发表'],
    ['<button>确定发布</button>','确定发布'],
    ['确认发表这条视频吗？<button>取消</button><button>确定</button>','确定'],
    ['是否发布？<button>发布</button>','发布'],
    ['确定要删除这条视频吗？<button>确定</button>','blocked'],
    ['<button>确认</button>','blocked'],
    ['是否发表该视频？<button disabled>确认发表</button>','blocked'],
    ['声明原创并发表<button>确认发表</button>','blocked'],
    ['<input type="checkbox"><button>确认发表</button>','blocked'],
    ['<button>确认发表</button><button>确认发布</button>','blocked']
  ]) {
    await inspectMarkup(nativeComposer()+'<div role="dialog">'+content+'</div>',{shadow:true,run:async(page,window)=>{
      const state=await inspectChannels(page);
      assert.equal(state.submitConfirmation,want,content);
      const root=window.document.querySelector('wujie-app').shadowRoot;
      assert.equal(root.querySelectorAll(CHANNELS_SELECTORS.publishConfirm).length,want==='blocked'?0:1);
      const check=async mode=>inspectChannels({evaluate:fn=>fn({mode})});
      assert.equal(await check('waitSubmitPrompt'),true);
      assert.equal(await check('waitAfterConfirm'),false);
    }});
  }
});
test('actual blank contenteditable attribute is read from the verified shadow composer',async()=>{
  const state=await inspectMarkup(nativeComposer(),{shadow:true});
  assert.equal(state.hasEditor,true);
  assert.equal(state.text,'第一行\n\n第二行\n第三行');
  assert.equal(state.mediaReady,true);
  assert.equal(state.composerVariant,'desktop-video-20261210');
  assert.equal(state.original,'not_requested');
  assert.equal(state.visibility,'platform_default');
  assert.equal(state.schedule,'immediate');
  assert.deepEqual(state.nativeChoices,[['位置','示例城市']]);
});
test('native default settings are limited to the exact complete verified composer',async()=>{
  for(const [html,options] of [
    [nativeComposer(),{url:'https://channels.weixin.qq.com/platform/post/edit'}],
    [nativeComposer().replace('material-edit-wrap','other-editor'),{}],
    [nativeComposer().replace('class="horizon-cover-wrap"','class="unknown-cover"'),{}],
    [nativeComposer('<div class="form-item"><div class="label">可见范围</div><button>仅自己</button></div>'),{}],
    [nativeComposer().replace('contenteditable=""','contenteditable="false"'),{}],
  ]) {
    const state=await inspectMarkup(html,options);
    assert.equal(state.composerVariant,'');
    assert.equal(state.original,'unknown');
    assert.equal(state.visibility,'unknown');
  }
});
test('explicit originality and restricted visibility override native defaults',async()=>{
  const state=await inspectMarkup(nativeComposer('<label><input type="checkbox" checked>声明原创</label><select><option selected>仅自己</option></select>'));
  assert.equal(state.original,'yes');
  assert.equal(state.visibility,'restricted');
});
test('native selected location is signed so later edits change the settings snapshot',async()=>{
  const before=await inspectMarkup(nativeComposer()),after=await inspectMarkup(nativeComposer().replace('示例城市','不显示位置'));
  assert.notEqual(before.settingsSignature,after.settingsSignature);
});

test('Wujie locator no-input failure uses one native mouse click only after actual DOM hit tests agree',async()=>{
  await inspectMarkup(nativeComposer(),{shadow:true,run:async(page,window)=>{
    await inspectChannels(page);
    const host=window.document.querySelector('wujie-app'),root=host.shadowRoot;
    const target=root.querySelector(CHANNELS_SELECTORS.publish);
    // The live Wujie child reports a backing Document instead of its real root.
    target.getRootNode=()=>({nodeType:9});
    root.elementFromPoint=()=>target;window.document.elementFromPoint=()=>host;
    let attempts=0,clicks=0;
    page.click=async()=>{attempts++;throw new Error('Locator matched 1 elements, but none can receive input; <wujie-app> intercepts pointer events');};
    page.mouse={click:async(x,y)=>{clicks++;assert.equal(x,50);assert.equal(y,15);}};
    await clickChannels(page,CHANNELS_SELECTORS.publish);
    assert.equal(attempts,1);assert.equal(clicks,1);
    root.elementFromPoint=()=>root.querySelector('.label');
    await assert.rejects(()=>clickChannels(page,CHANNELS_SELECTORS.publish),/none can receive/);
    assert.equal(clicks,1);
    root.elementFromPoint=()=>target;window.document.elementFromPoint=()=>window.document.body;
    await assert.rejects(()=>clickChannels(page,CHANNELS_SELECTORS.publish),/none can receive/);
    assert.equal(clicks,1);
  }});
});
test('generic click timeouts, permissions and uncertain dispatch never receive a mouse retry',async()=>{
  for(const message of ['page.click timed out','user control active','permission prompt',
    'Locator matched 1 elements, but none can receive input; <div> intercepts pointer events']) {
    let clicks=0,inspects=0;
    const page={click:async()=>{throw new Error(message);},evaluate:async()=>{inspects++;return {x:1,y:1};},mouse:{click:async()=>clicks++}};
    await assert.rejects(()=>clickChannels(page,CHANNELS_SELECTORS.publish));
    assert.equal(clicks,0);assert.equal(inspects,0);
  }
});

function pngHeader(width,height,colour=0) {
  const crc=bytes=>{let value=0xffffffff;for(const byte of bytes){value^=byte;for(let bit=0;bit<8;bit++)value=value&1?(value>>>1)^0xedb88320:value>>>1;}return (value^0xffffffff)>>>0;};
  const chunk=(type,data)=>{const label=Buffer.from(type),out=Buffer.alloc(data.length+12);out.writeUInt32BE(data.length,0);label.copy(out,4);data.copy(out,8);out.writeUInt32BE(crc(Buffer.concat([label,data])),data.length+8);return out;};
  const header=Buffer.alloc(13);header.writeUInt32BE(width,0);header.writeUInt32BE(height,4);header[8]=8;header[9]=6;
  const stride=width*4,raw=Buffer.alloc(height*(stride+1));
  for(let y=0;y<height;y++)for(let x=0;x<width;x++){raw[y*(stride+1)+1+x*4]=colour;raw[y*(stride+1)+4+x*4]=255;}
  return Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),chunk('IHDR',header),chunk('IDAT',deflateSync(raw)),chunk('IEND',Buffer.alloc(0))]);
}
test('paired complete-frame covers bind both exact files and reject a missing or wrong-ratio side',()=>{
  const portrait=path.join(dir,'portrait.png'),landscape=path.join(dir,'landscape.png');
  fs.writeFileSync(portrait,pngHeader(1080,1440));fs.writeFileSync(landscape,pngHeader(1440,1080));
  const input={...data(),cover_file_vertical:portrait,cover_file_horizontal:landscape};
  const first=validateChannelsInput(input);
  assert.equal(first.coverFiles.portrait,portrait);assert.equal(first.coverFiles.landscape,landscape);
  assert.equal(first.coverInfo.length,2);
  assert.throws(()=>validateChannelsInput({...input,cover_file_horizontal:''}),/完整/);
  assert.throws(()=>validateChannelsInput({...input,cover_file_horizontal:portrait}),/比例/);
  const before=fs.statSync(landscape);fs.writeFileSync(landscape,pngHeader(1440,1080,1));
  fs.utimesSync(landscape,before.atime,before.mtime);
  assert.notEqual(validateChannelsInput(input).request_hash,first.request_hash);
});
test('each native cover slot receives its own aspect-specific approved file',async()=>{
  const portrait=path.join(dir,'ready-portrait.png'),landscape=path.join(dir,'ready-landscape.png');
  fs.writeFileSync(portrait,pngHeader(1080,1440));fs.writeFileSync(landscape,pngHeader(1440,1080));
  const input={...data(),cover_file_vertical:portrait,cover_file_horizontal:landscape};
  const {ctx}=await ready(input);
  const actual=ctx.page.actions.filter(([name,selector])=>name==='upload'&&selector===CHANNELS_SELECTORS.coverFile).map(row=>row[2][0]);
  assert.deepEqual(actual,[landscape,portrait]);
});

test('an exact legacy owned upload may add derived covers before any cover action',async()=>{
  const portrait=path.join(dir,'migration-portrait.png'),landscape=path.join(dir,'migration-landscape.png');
  fs.writeFileSync(portrait,pngHeader(1080,1440));fs.writeFileSync(landscape,pngHeader(1440,1080));
  const page=new FakePage();page.uploadPending=true;
  const {ctx}=context(page),legacy=data();
  assert.equal((await prepareChannels(legacy,ctx)).state,'user_editing');
  const oldHash=ctx.draft.channels.request_hash;
  const paired={...legacy,cover_file_vertical:portrait,cover_file_horizontal:landscape};
  Object.assign(page.state,{mediaReady:true,uploadBusy:false,errors:[]});page.uploadPending=false;
  assert.equal((await prepareChannels(paired,ctx)).state,'ready');
  assert.notEqual(ctx.draft.channels.request_hash,oldHash);
  assert.equal(uploads(page),1);
});
test('derived-cover migration never admits changed copy, source, native edits or started cover/submission',async()=>{
  const portrait=path.join(dir,'migration-block-portrait.png'),landscape=path.join(dir,'migration-block-landscape.png');
  fs.writeFileSync(portrait,pngHeader(1080,1440));fs.writeFileSync(landscape,pngHeader(1440,1080));
  const replacement=path.join(dir,'other-video.mp4');fs.writeFileSync(replacement,'different video');
  for(const change of ['copy','video','cover','native','cover_pending','cover_done','submission']) {
    const page=new FakePage();page.uploadPending=true;
    const {ctx}=context(page),legacy=data();await prepareChannels(legacy,ctx);
    const oldHash=ctx.draft.channels.request_hash;
    const paired={...legacy,cover_file_vertical:portrait,cover_file_horizontal:landscape};
    if(change==='copy')paired.text='其他推荐文字';
    if(change==='video')paired.media_file=replacement;
    if(change==='cover')paired.cover_file=portrait;
    if(change==='native')page.state.text='用户在平台修改了正文';
    if(change==='cover_pending')ctx.draft.channels.cover_in_progress={slot:'landscape'};
    if(change==='cover_done')ctx.draft.channels.covers_done={landscape:true};
    if(change==='submission')ctx.draft.submission_started=true;
    Object.assign(page.state,{mediaReady:true,uploadBusy:false,errors:[]});page.actions=[];
    const out=await prepareChannels(paired,ctx);
    assert.ok(['user_editing','uncertain'].includes(out.state),change);
    assert.equal(ctx.draft.channels.request_hash,oldHash,change);
    assert.deepEqual(page.actions,[],change);
  }
});

test('completed paste with clipboard restoration warning is reconciled without another paste',async()=>{
  const page=new FakePage(),paste=page.keyboard.insertText;
  page.keyboard.insertText=async options=>{await paste(options);throw new Error('The paste completed, but ego-browser could not restore the clipboard. Do not retry the paste.');};
  const {ctx}=context(page);
  assert.equal((await prepareChannels(data(),ctx)).state,'ready');
  assert.equal(page.actions.filter(([name])=>name==='paste').length,1);
  assert.equal(ctx.draft.channels.body_done,true);assert.equal(ctx.draft.channels.pending_copy,undefined);
});
test('an interrupted copy operation only resumes after its exact result is visible and unrelated fields are unchanged',async()=>{
  for(const change of ['exact','empty','different','other-field']) {
    const page=new FakePage(),paste=page.keyboard.insertText;
    page.keyboard.insertText=async options=>{await paste(options);throw new Error('transport interrupted');};
    const {ctx}=context(page);
    assert.equal((await prepareChannels(data(),ctx)).state,'user_editing');
    assert.equal(ctx.draft.channels.pending_copy.kind,'text');
    if(change==='empty')page.state.text='';
    if(change==='different')page.state.text='用户改写';
    if(change==='other-field')page.state.title='用户修改标题';
    const count=page.actions.filter(([name])=>name==='paste').length;
    assert.equal((await prepareChannels(data(),ctx)).state,change==='exact'?'ready':'user_editing');
    assert.equal(page.actions.filter(([name])=>name==='paste').length,count);
  }
});

function pairedInput(label) {
  const portrait=path.join(dir,label+'-portrait.png'),landscape=path.join(dir,label+'-landscape.png');
  fs.writeFileSync(portrait,pngHeader(12,16));fs.writeFileSync(landscape,pngHeader(16,12));
  return {...data(),cover_file_vertical:portrait,cover_file_horizontal:landscape};
}
test('an interrupted cover opening resumes only the same untouched owned editor',async()=>{
  for(const changed of [false,true]) {
    const page=new FakePage(),{ctx}=context(page),input=pairedInput('opening-'+changed);
    let first=true;
    page.beforeClick=selector=>{if(selector===CHANNELS_SELECTORS.coverEntry&&first){first=false;throw new Error('Opening interrupted before input');}};
    assert.equal((await prepareChannels(input,ctx)).state,'user_editing');
    assert.equal(ctx.draft.channels.cover_in_progress.stage,'opening');
    page.beforeClick=null;
    if(changed)page.state.text='用户新正文';
    const count=page.actions.length;
    assert.equal((await prepareChannels(input,ctx)).state,changed?'user_editing':'ready');
    if(changed)assert.equal(page.actions.length,count);
  }
});
test('an exact already-uploaded owned cover resumes without selecting that file again',async()=>{
  const page=new FakePage(),{ctx}=context(page),input=pairedInput('uploaded'),upload=page.setInputFiles.bind(page);
  let first=true;
  page.setInputFiles=async(selector,files)=>{await upload(selector,files);if(selector===CHANNELS_SELECTORS.coverFile&&first){first=false;throw new Error('Transport interrupted after upload');}};
  assert.equal((await prepareChannels(input,ctx)).state,'user_editing');
  assert.equal(ctx.draft.channels.cover_in_progress.stage,'uploading');
  assert.equal((await prepareChannels(input,ctx)).state,'ready');
  assert.equal(page.actions.filter(([name,selector])=>name==='upload'&&selector===CHANNELS_SELECTORS.coverFile).length,2);
});
test('missing, replaced or cropped pending native cover is never re-uploaded or confirmed',async()=>{
  for(const change of ['missing','file','pixels','frame']) {
    const page=new FakePage(),{ctx}=context(page),input=pairedInput('changed-'+change),upload=page.setInputFiles.bind(page);
    page.setInputFiles=async(selector,files)=>{await upload(selector,files);if(selector===CHANNELS_SELECTORS.coverFile)throw new Error('Transport interrupted after upload');};
    await prepareChannels(input,ctx);
    if(change==='missing')page.nativeCoverProof=null;
    if(change==='file')page.nativeCoverProof.files[0].name='user-image.png';
    if(change==='pixels')page.nativeCoverProof.pixel_sha256='0'.repeat(64);
    if(change==='frame')page.nativeCoverProof.completeFrame=false;
    const count=page.actions.length;
    assert.equal((await prepareChannels(input,ctx)).state,'user_editing');
    assert.equal(page.actions.length,count);
  }
});
test('a saved cover is reconciled from a fresh selected image without clicking confirmation twice',async()=>{
  const page=new FakePage(),{ctx}=context(page),input=pairedInput('saved'),click=page.click.bind(page);
  let first=true;
  page.click=async selector=>{await click(selector);if(selector===CHANNELS_SELECTORS.coverConfirm&&first){first=false;throw new Error('Transport interrupted after native save');}};
  assert.equal((await prepareChannels(input,ctx)).state,'user_editing');
  assert.equal(ctx.draft.channels.cover_in_progress.stage,'saving');
  assert.equal((await prepareChannels(input,ctx)).state,'ready');
  assert.equal(page.actions.filter(([name,selector])=>name==='click'&&selector===CHANNELS_SELECTORS.coverConfirm).length,2);
});
test('a pending save with an open editor or unrelated cover changes is never clicked again',async()=>{
  for(const change of ['open','other-cover','missing-proof']) {
    const page=new FakePage(),{ctx}=context(page),input=pairedInput('save-block-'+change),click=page.click.bind(page);
    page.click=async selector=>{
      if(selector===CHANNELS_SELECTORS.coverConfirm){if(change!=='open')await click(selector);throw new Error('Save interrupted');}
      return click(selector);
    };
    await prepareChannels(input,ctx);
    if(change==='other-cover'){page.state.covers.portrait=image('user-cover');page.syncCover();}
    if(change==='missing-proof')delete ctx.draft.channels.cover_in_progress.verified;
    const count=page.actions.length;
    assert.equal((await prepareChannels(input,ctx)).state,'user_editing');
    assert.equal(page.actions.length,count);
  }
});
test('real visible croppie canvas proves exact pixels and tolerates only subpixel rounding',async()=>{
  const html='<div class="weui-desktop-dialog"><h3 class="weui-desktop-dialog__title">编辑分享卡片</h3>'+
    '<div class="cr-boundary"><canvas class="cr-image" width="4" height="3"></canvas><div class="cr-viewport"></div></div>'+
    '<div class="single-cover-uploader-wrap"><input type="file" accept="image/png"></div>'+
    '<div style="display:none"><div class="weui-desktop-dialog"><h3>裁剪封面图</h3><canvas class="cr-image"></canvas></div></div>'+
    '<button>取消</button><button>确认</button></div>';
  await inspectMarkup(html,{shadow:true,run:async(page,window)=>{
    const root=window.document.querySelector('wujie-app').shadowRoot,canvas=root.querySelector('canvas.cr-image'),viewport=root.querySelector('.cr-viewport');
    const rgba=new Uint8ClampedArray(4*3*4).fill(200);
    canvas.width=4;canvas.height=3;canvas.getContext=()=>({getImageData:()=>({data:rgba})});
    canvas.getBoundingClientRect=()=>({left:49.984,top:49.988,right:450.016,bottom:350.012,width:400.032,height:300.024});
    viewport.getBoundingClientRect=()=>({left:50,top:50,right:450,bottom:350,width:400,height:300});
    root.querySelector('input[type=file]').files=[{name:'approved-share.png',size:123,lastModified:1000}];
    const state=await inspectChannels(page);
    assert.equal(state.cropOpen,false);assert.equal(state.coverOpen,true);assert.equal(state.coverCanvas.completeFrame,true);
    assert.ok(state.coverDialogPreview.signature.length<500);
    const proof=await inspectChannelsCover(page);
    assert.equal(proof.pixel_sha256,crypto.createHash('sha256').update(rgba).digest('hex'));
    assert.equal(proof.slot,'landscape');assert.equal(proof.files[0].name,'approved-share.png');
    canvas.getBoundingClientRect=()=>({left:49.8,top:50,right:450.2,bottom:350,width:400.4,height:300});
    assert.equal(await inspectChannelsCover(page),null);
  }});
});

test('a final native mouse fallback rechecks approval after the locator delay',async()=>{
  let clicks=0;
  const page={click:async()=>{throw new Error('Locator matched 1 elements, but none can receive input; <wujie-app> intercepts pointer events');},
    evaluate:async()=>({x:10,y:20}),mouse:{click:async()=>clicks++}};
  await assert.rejects(()=>clickChannels(page,CHANNELS_SELECTORS.publish,async()=>false),/草稿发生变化/);
  assert.equal(clicks,0);
  await clickChannels(page,CHANNELS_SELECTORS.publish,async()=>true);
  assert.equal(clicks,1);
});

test('proven Wujie zero-input failures release the new lock before an explicit retry',async()=>{
  for(const failure of ['no-hit','changed-before-fallback','lost-hit-after-recheck','hit-test-threw']) {
    const {ctx,input,writes}=await ready(),page=ctx.page,click=page.click.bind(page),evaluate=page.evaluate.bind(page);
    let locatorAttempts=0,mouseDispatches=0,hitReads=0;
    page.click=async selector=>{
      if(selector!==CHANNELS_SELECTORS.publish)return click(selector);
      locatorAttempts++;
      if(failure==='changed-before-fallback')page.state.submitEnabled=false;
      throw new Error('Locator matched 1 elements, but none can receive input; <wujie-app> intercepts pointer events');
    };
    page.evaluate=async(fn,request)=>{
      if(request?.mode==='clickPoint') {
        hitReads++;
        if(failure==='hit-test-threw')throw new Error('frame detached before mouse input');
        return failure==='no-hit'||failure==='lost-hit-after-recheck'&&hitReads===2?null:{x:10,y:20};
      }
      return evaluate(fn,request);
    };
    page.mouse={click:async()=>{mouseDispatches++;throw new Error('Unexpected mouse input');}};
    const out=await publishChannels(input,ctx);
    assert.equal(out.state,'error');assert.equal(locatorAttempts,1);assert.equal(mouseDispatches,0);
    assert.equal(ctx.draft.submission_started,undefined);assert.equal(writes.at(-1).submission_started,undefined);
    page.click=click;page.evaluate=evaluate;page.state.submitEnabled=true;page.successAfterClick=true;
    assert.equal((await publishChannels(input,ctx)).state,'published');
    assert.equal(submitted(page),1);assert.equal(mouseDispatches,0);
  }
});

test('any native fallback mouse dispatch failure retains the lock even with a lookalike no-input message',async()=>{
  for(const message of ['Transport lost after mouse dispatch','EGO_USER_CONTROL: control is with user',
    'Locator matched 1 elements, but none can receive input; <wujie-app> intercepts pointer events']) {
    const {ctx,input}=await ready(),page=ctx.page,evaluate=page.evaluate.bind(page);
    let locatorAttempts=0,mouseDispatches=0;
    page.click=async()=>{
      locatorAttempts++;
      throw new Error('Locator matched 1 elements, but none can receive input; <wujie-app> intercepts pointer events');
    };
    page.evaluate=async(fn,request)=>request?.mode==='clickPoint'?{x:10,y:20}:evaluate(fn,request);
    page.mouse={click:async()=>{mouseDispatches++;throw new Error(message);}};
    assert.equal((await publishChannels(input,ctx)).state,'uncertain');
    assert.equal(ctx.draft.submission_started,true);
    assert.equal((await publishChannels(input,ctx)).state,'uncertain');
    assert.equal(locatorAttempts,1);assert.equal(mouseDispatches,1);
  }
});

test('a success observed during the Wujie fallback check is reconciled without clearing its lock',async()=>{
  for(const matching of [true,false]) {
    const {ctx,input}=await ready(),page=ctx.page,evaluate=page.evaluate.bind(page);let mouseDispatches=0;
    page.click=async()=>{
      Object.assign(page.state,{success:true,receiptSignature:'concurrent-fallback-success',
        receiptTitle:matching?input.title:'其他作品的短标题'});
      throw new Error('Locator matched 1 elements, but none can receive input; <wujie-app> intercepts pointer events');
    };
    page.evaluate=async(fn,request)=>request?.mode==='clickPoint'?{x:10,y:20}:evaluate(fn,request);
    page.mouse={click:async()=>mouseDispatches++};
    const expected=matching?'published':'uncertain';
    assert.equal((await publishChannels(input,ctx)).state,expected);
    assert.equal(ctx.draft.submission_started,true);assert.equal(mouseDispatches,0);
    assert.equal((await publishChannels(input,ctx)).state,expected);assert.equal(mouseDispatches,0);
  }
});

test('native clearing input.files after decoding still accepts exact approved complete canvas pixels',async()=>{
  const page=new FakePage(),{ctx}=context(page),input=pairedInput('cleared-input'),upload=page.setInputFiles.bind(page);
  page.setInputFiles=async(selector,files)=>{await upload(selector,files);if(selector===CHANNELS_SELECTORS.coverFile){page.nativeCoverProof.files=[];page.state.coverUploadFiles=[];}};
  assert.equal((await prepareChannels(input,ctx)).state,'ready');
  assert.equal(ctx.draft.channels.last_cover_upload,undefined);
  assert.equal(page.actions.filter(([name,selector])=>name==='upload'&&selector===CHANNELS_SELECTORS.coverFile).length,2);
});

test('browser-level interruptions remain structured even after the durable submission boundary',async()=>{
  for(const point of ['prepare','click','reconcile']) {
    const message='EGO_USER_CONTROL: control is with user; do not retry';
    let ctx,input=data();
    if(point==='prepare') {
      ({ctx}=context());ctx.page.evaluate=async()=>{throw new Error(message);};
      const out=await prepareChannels(input,ctx);
      assert.equal(out.workspace_blocked,true);assert.equal(out.control_required,true);continue;
    }
    ({ctx,input}=await ready());
    if(point==='click')ctx.page.beforeClick=selector=>{if(selector===CHANNELS_SELECTORS.publish)throw new Error(message);};
    if(point==='reconcile'){ctx.draft.submission_started=true;ctx.page.evaluate=async()=>{throw new Error(message);};}
    const out=await publishChannels(input,ctx);
    assert.equal(out.state,'uncertain');assert.equal(out.workspace_blocked,true);assert.equal(out.control_required,true);
    assert.equal(ctx.draft.submission_started,true);
  }
});
test('a completed click survives a page transition and propagates browser-level control loss',async()=>{
  for(const blocked of [false,true]) {
    const {ctx,input}=await ready();
    ctx.page.beforeClick=()=>{ctx.page.evaluate=async()=>{throw new Error(blocked?'EGO_USER_CONTROL: control is with user':'Execution context destroyed');};};
    const out=await publishChannels(input,ctx);
    assert.equal(out.state,'published');assert.equal(!!out.workspace_blocked,blocked);assert.equal(!!out.control_required,blocked);
    assert.equal(submitted(ctx.page),1);
  }
});

test('native default covers finish and stabilize before the first copy baseline is recorded',async()=>{
  const page=new FakePage(),upload=page.setInputFiles.bind(page);
  page.setInputFiles=async(selector,files)=>{
    await upload(selector,files);
    if(selector===CHANNELS_SELECTORS.upload){page.state.covers={landscape:image('',false),portrait:image('',false)};page.state.initialCoversReady=false;page.syncCover();}
  };
  let waits=0;
  page.waitForFunction=async(fn,request)=>{
    if(request?.mode==='waitInitialCovers') {
      page.state.covers={landscape:image('https://finder.video.qq.com/first-landscape'),portrait:image('https://finder.video.qq.com/first-portrait')};
      page.state.initialCoversReady=true;page.syncCover();
    }
    if(request?.mode==='waitStableInitialCovers'&&waits++===0) {
      page.state.covers={landscape:image('https://finder.video.qq.com/final-landscape'),portrait:image('https://finder.video.qq.com/final-portrait')};page.syncCover();
    }
  };
  const {ctx}=context(page);
  assert.equal((await prepareChannels(data(),ctx)).state,'ready');
  assert.equal(waits,2);
  assert.equal(page.actions.filter(([name])=>name==='paste').length,1);
});
test('incomplete default covers retain upload progress without writing text or adopting a baseline',async()=>{
  const page=new FakePage(),upload=page.setInputFiles.bind(page);
  page.setInputFiles=async(selector,files)=>{await upload(selector,files);if(selector===CHANNELS_SELECTORS.upload){page.state.covers.portrait=image('',false);page.syncCover();}};
  const {ctx}=context(page);
  assert.equal((await prepareChannels(data(),ctx)).state,'user_editing');
  assert.equal(ctx.draft.channels.media_recorded,undefined);
  assert.equal(page.actions.filter(([name])=>['paste','fill'].includes(name)).length,0);
  assert.equal(uploads(page),1);
});
test('actual selected native video labels are preserved even outside the AI/repost choices',async()=>{
  const state=await inspectMarkup(nativeComposer().replace('含AI生成内容','内容为自行拍摄'));
  assert.equal(state.contentLabel,'内容为自行拍摄');
  const empty=await inspectMarkup(nativeComposer().replace('含AI生成内容','选择视频标注'));
  assert.equal(empty.contentLabel,'');
});

test('the owned portrait recommendation uses direct edit and keeps the approved cover',async()=>{
  const page=new FakePage();page.recommendPortrait=true;
  const {ctx}=await ready(pairedInput('direct-edit'),page);
  assert.equal(page.actions.filter(([name,selector])=>name==='click'&&selector===CHANNELS_SELECTORS.coverDirect).length,1);
  assert.equal(ctx.draft.channels.covers_done.portrait,true);
});
test('a recommendation for another slot or without a unique direct-edit button is preserved',async()=>{
  for(const change of ['wrong-slot','missing-button']) {
    const page=new FakePage();page.recommendPortrait=true;
    if(change==='wrong-slot')page.wrongRecommendedSlot=true;else page.missingCoverDirect=true;
    const {ctx}=context(page),out=await prepareChannels(pairedInput('direct-block-'+change),ctx);
    assert.equal(out.state,'user_editing');
    assert.equal(page.actions.filter(([name,selector])=>name==='click'&&selector===CHANNELS_SELECTORS.coverDirect).length,0);
    assert.equal(ctx.draft.channels.cover_in_progress.slot,'portrait');
  }
});
test('actual native recommendation is associated only with its one open cover slot',async()=>{
  const popup='<div class="ant-popover"><div class="img-recommend-wrap"><div class="title">使用此素材作为封面？</div>'+
    '<div class="btn-directly-edit"><button>直接编辑</button></div><div class="btn-use"><button>使用素材</button></div></div></div>';
  const html=nativeComposer().replace('class="vertical-cover-wrap"','class="vertical-cover-wrap ant-popover-open"')+popup;
  const state=await inspectMarkup(html,{shadow:true});
  assert.equal(state.coverRecommendationOpen,true);assert.equal(state.coverRecommendationSlot,'portrait');
  const ambiguous=await inspectMarkup(html.replace('class="horizon-cover-wrap"','class="horizon-cover-wrap ant-popover-open"'));
  assert.equal(ambiguous.coverRecommendationSlot,'');
});

test('a transient not-ready snapshot after the upload wait keeps observing the same upload',async()=>{
  const page=new FakePage(),upload=page.setInputFiles.bind(page);let reads=0;
  page.setInputFiles=async(selector,files)=>{await upload(selector,files);if(selector===CHANNELS_SELECTORS.upload)Object.assign(page.state,{mediaReady:false,uploadBusy:true});};
  page.waitForFunction=async(fn,request)=>{
    if(request?.mode==='waitInitialCovers'&&++reads===2)Object.assign(page.state,{mediaReady:true,uploadBusy:false});
  };
  const {ctx}=context(page);
  assert.equal((await prepareChannels(data(),ctx)).state,'ready');
  assert.equal(reads,2);assert.equal(uploads(page),1);
});

test('reviewed link-free captions do not append a source URL at native submission',()=>{
  const input={...data(),text:'GTA 6 的寻宝传闻，保险箱密码731997。',source_in_caption:false};
  const result=validateChannelsInput(input);
  assert.equal(result.text,input.text);
  assert(!result.body.includes(input.source_url));
  assert.equal(result.source,input.source_url);
});

test('actual unchecked native originality wording is not mistaken for an unknown declaration',async()=>{
 const native='<div class="form-item"><div class="label">原创声明</div><label><input type="checkbox">声明后，作品将展示原创标记，有机会获得广告收入。</label></div>';
 const state=await inspectMarkup(nativeComposer(native));
 assert.equal(state.original,'no');
 assert.equal(state.visibility,'platform_default');
 assert.equal(state.schedule,'immediate');
 assert.equal((await inspectMarkup(nativeComposer(native.replace('type="checkbox"','type="checkbox" checked')))).original,'yes');
 const restricted=await inspectMarkup(nativeComposer(native+'<label><input type="radio" checked>仅自己可见</label>'));
 assert.equal(restricted.visibility,'restricted');
});

test('native cover entry offscreen after text editing scrolls then verifies the real click point',async()=>{
 const calls=[];let scrolled=false;
 const page={
  async click(){throw Error('Selector matched 1 elements, but none can receive input; <wujie-app> intercepts pointer events');},
  async evaluate(fn,arg){
   calls.push(arg.mode);
   if(arg.mode==='scrollTarget'){scrolled=true;return true;}
   if(arg.mode==='clickPoint')return scrolled?{x:100,y:200}:null;
   throw Error('unexpected');
  },
  mouse:{click:async(x,y)=>calls.push(['native',x,y])}
 };
 await clickChannels(page,CHANNELS_SELECTORS.coverEntry);
 assert.deepEqual(calls,['clickPoint','scrollTarget','clickPoint',['native',100,200]]);
});


test('live vertical-video combined 3:4 card is recognized only from the verified native structure',async()=>{
 const html=nativeComposer('<div class="form-item"><div class="label">声明原创</div><label><input type="checkbox">声明后，作品将展示原创标记，有机会获得广告收入。</label></div>')
  .replace('<div class="horizon-cover-wrap"><img src="https://example.invalid/share.jpg"></div>','')
  .replace('<img src="https://example.invalid/portrait.jpg"></div>','<img src="https://finder.video.qq.com/fixture.jpg"><div class="cover-tips">个人主页和分享卡片(3:4)</div></div>')
  .replace('<video src=', '<video data-width="1080" data-height="1920" src=');
 const state=await inspectMarkup(html,{shadow:true});
 assert.equal(state.composerVariant,'desktop-portrait-combined-20261211');
 assert.deepEqual(state.requiredCovers,['portrait']);
 assert.equal(state.initialCoversReady,true);
 assert.equal(state.original,'no');assert.equal(state.visibility,'platform_default');
 for(const altered of [html.replace('个人主页和分享卡片(3:4)','其他卡片'),html.replace('data-height="1920"','data-height="720"')]){
  const v=await inspectMarkup(altered,{shadow:true});
  assert.equal(v.composerVariant,'');assert.equal(v.initialCoversReady,false);
 }
 const editor='<div class="weui-desktop-dialog"><h3 class="weui-desktop-dialog__title">编辑封面</h3><div class="single-cover-uploader-wrap"><input type="file" accept="image/png"></div><div>个人主页卡片预览</div><div>分享卡片预览</div><button>确认</button></div>';
 assert.equal((await inspectMarkup(html+editor,{shadow:true})).coverSlot,'portrait');
 assert.equal((await inspectMarkup(html+editor.replace('分享卡片预览','其他预览'),{shadow:true})).coverSlot,'');
});
test('portrait-only combined native composer prepares its one actual cover and keeps attribution separate',async()=>{
 const page=new FakePage();
 page.afterUpload={composerVariant:'desktop-portrait-combined-20261211',visibility:'platform_default',
   covers:{landscape:image('',false),portrait:image('auto:portrait')},coverSlots:{landscape:false,portrait:true},initialCoversReady:true};
 const originalWait=page.waitForFunction.bind(page);
 page.waitForFunction=async(fn,request)=>{
   if(request?.mode==='waitInitialCovers')return true;
   return originalWait(fn,request);
 };
 const origEval=page.evaluate.bind(page);
 page.evaluate=async(fn,request)=>{
  if(request?.mode==='repostSource'||request?.mode==='repostConfirm')return page.state.repostSourceOpen;
  return origEval(fn,request);
 };
 const origFill=page.fill.bind(page);
 page.fill=async(selector,value)=>{
  if(selector===CHANNELS_SELECTORS.repostSource){page.actions.push(['fill-source',value]);page.state.repostSourceValue=value;return;}
  return origFill(selector,value);
 };
 const origClick=page.click.bind(page);
 page.click=async selector=>{
  if(selector===CHANNELS_SELECTORS.repostConfirm){page.actions.push(['save-source']);page.state.repostSourceOpen=false;page.state.repostSourceText='转载来源: '+page.state.repostSourceValue;return;}
  await origClick(selector);
  if(selector===CHANNELS_SELECTORS.choice&&page.pending==='内容为转载'){page.state.repostSourceOpen=true;page.state.repostSourceValue='';}
 };
 const input={...data(),source_in_caption:false};
 const {ctx}=context(page),out=await prepareChannels(input,ctx);
 assert.equal(out.state,'ready',out.message);
 assert.equal(page.state.title,input.title);
 assert.equal(page.state.text.includes(input.source_url),false);
 assert.equal(ctx.draft.channels.repost_source_done,input.source_url);
 assert.deepEqual(ctx.draft.channels.covers_done,{portrait:true});
 assert.equal(page.actions.filter(x=>x[0]==='upload'&&x[1]===CHANNELS_SELECTORS.upload).length,1);
 assert.equal(page.actions.filter(x=>x[0]==='upload'&&x[1]===CHANNELS_SELECTORS.coverFile).length,1);
 assert.equal(submitted(page),0);
 assert.equal((await prepareChannels(input,ctx)).state,'ready');
 assert.equal(page.actions.filter(x=>x[0]==='save-source').length,1);
});
test('native repost attribution dialog is not a publication confirmation',async()=>{
 const dialog='<div class="weui-desktop-dialog"><h3 class="weui-desktop-dialog__title">添加转载来源</h3><textarea class="repost-textarea" placeholder="在此处填写转载来源，例如视频链接或账号名等" maxlength="500">https://example.org/original</textarea><button>取消</button><button>完成</button></div>';
 await inspectMarkup(nativeComposer()+dialog,{shadow:true,run:async(page,window)=>{
  const state=await inspectChannels(page);
  assert.equal(state.repostSourceOpen,true);
  assert.equal(state.submitConfirmation,'');
  const root=window.document.querySelector('wujie-app').shadowRoot;
  assert.equal(root.querySelectorAll(CHANNELS_SELECTORS.publishConfirm).length,0);
 }});
});
