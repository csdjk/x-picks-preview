import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {prepareChannels,publishChannels,validateChannelsInput,CHANNELS_ENTRY_URL,CHANNELS_SELECTORS} from './channels_publish.mjs';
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
    this.actions=[];this.keyboard={paste:async({text})=>{this.actions.push(['paste',text]);this.state.text=text;this.afterMutation?.('text');}};
  }
  async evaluate(fn,request) {
    if(!request?.mode)throw new Error('Unexpected DOM request');
    switch(request.mode) {
      case 'inspect':return structuredClone(this.state);
      case 'token':this.state.token=request.token;return true;
      case 'choice':this.pending=request.text;return this.missingChoice!==request.text;
      case 'coverEntry':this.pendingSlot=request.slot;return !this.missingCoverEntry&&this.state.coverSlots[request.slot];
      case 'coverFile':return !this.missingCoverFile&&this.state.coverOpen;
      case 'coverConfirm':this.confirmCrop=!!request.crop;return !this.missingCoverConfirm;
      default:return true;
    }
  }
  async goto(url){this.actions.push(['goto',url]);this.state.url=url;this.state.isChannels=true;}
  async waitForFunction(){return true;}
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
    if(selector===CHANNELS_SELECTORS.coverEntry){this.state.coverOpen=true;this.state.coverDialogPreview=image('auto:'+this.pendingSlot);return;}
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
test('durable submission marker precedes one native click and only new matching success is accepted',async()=>{
  const {ctx,writes,input}=await ready();ctx.page.successAfterClick=true;
  ctx.page.beforeClick=selector=>{if(selector===CHANNELS_SELECTORS.publish)assert.equal(writes.at(-1).submission_started,true);};
  assert.equal((await publishChannels(input,ctx)).state,'published');assert.equal(ctx.draft.published,true);assert.equal(submitted(ctx.page),1);
  assert.equal((await publishChannels(input,ctx)).state,'published');assert.equal(submitted(ctx.page),1);
});
test('navigation, disappearing buttons, unrelated receipts and interrupted clicks remain locked',async()=>{
  for(const patch of [{},{navigateWithoutReceipt:true},{submitError:true},{successAfterClick:true,receiptTitle:'其他作品的短标题'}]) {
    const {ctx,input}=await ready();Object.assign(ctx.page,patch);
    assert.equal((await publishChannels(input,ctx)).state,'uncertain');
    assert.equal((await publishChannels(input,ctx)).state,'uncertain');
    assert.equal((await prepareChannels(input,ctx)).state,'uncertain');assert.equal(submitted(ctx.page),1);
  }
});
test('failed durable writes prevent the final click and do not clear the uncertainty lock',async()=>{
  const {ctx,input}=await ready();ctx.saveDraft=async()=>{throw new Error('Disk full');};
  assert.equal((await publishChannels(input,ctx)).state,'uncertain');assert.equal(submitted(ctx.page),0);
  assert.equal((await publishChannels(input,ctx)).state,'uncertain');assert.equal(submitted(ctx.page),0);
});
test('stale success, disabled buttons, busy processing or open dialogs cannot submit',async()=>{
  for(const patch of [{success:true,receiptSignature:'old'},{submitEnabled:false},{uploadBusy:true},{mediaReady:false},{coverOpen:true},{cropOpen:true},{errors:['上传失败']}]) {
    const {ctx,input}=await ready();Object.assign(ctx.page.state,patch);
    assert.equal((await publishChannels(input,ctx)).state,'user_editing');assert.equal(submitted(ctx.page),0);
  }
});
test('later matching receipt resolves an uncertain job without another submission',async()=>{
  const {ctx,input}=await ready();assert.equal((await publishChannels(input,ctx)).state,'uncertain');
  Object.assign(ctx.page.state,{success:true,receiptTitle:input.title,receiptSignature:'later-success',receiptLink:'https://channels.weixin.qq.com/platform/post/list'});
  assert.equal((await publishChannels(input,ctx)).state,'published');assert.equal(submitted(ctx.page),1);
});

test('a preassigned random job token is claimed only on a fresh empty page',async()=>{
  const {ctx}=context();ctx.draft.token='preassigned-random-job-token';
  assert.equal((await prepareChannels(data(),ctx)).state,'ready');
  assert.equal(ctx.page.state.token,'preassigned-random-job-token');
});
