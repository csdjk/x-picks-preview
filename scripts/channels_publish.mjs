// Channels adapter. Current DOM selectors are based on the local, previously
// verified uploader; a live editor check remains required before enabling it.
// The caller owns the task Space, account selection and durable publication job.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const CHANNELS_ENTRY_URL = 'https://channels.weixin.qq.com/platform';
export const CHANNELS_REVIEW_URL = 'https://channels.weixin.qq.com/platform/post/list';
export const CHANNELS_SELECTORS = Object.freeze({
  entry:'[data-xpicks-channels-entry="true"]',
  upload:'[data-xpicks-channels-upload="true"]',
  title:'[data-xpicks-channels-title="true"]',
  editor:'[data-xpicks-channels-editor="true"]',
  choice:'[data-xpicks-channels-choice="true"]',
  publish:'[data-xpicks-channels-publish="true"]',
  coverEntry:'[data-xpicks-channels-cover-entry="true"]',
  coverFile:'[data-xpicks-channels-cover-file="true"]',
  coverConfirm:'[data-xpicks-channels-cover-confirm="true"]',
});
const clean=value=>String(value??'').replace(/\r\n?/g,'\n').replace(/\u00a0/g,' ').replace(/[ \t]+\n/g,'\n').trim();
const hash=value=>crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
const result=(state,message,url)=>({state,...(message?{message}:{}),...(url?{url}:{})});
const human=error=>/user.?control|permission prompt|inactive|unassigned|验证码|安全验证|通知权限|用户接管/i.test(error?.message||'');
const preserved=()=>result('user_editing','视频号草稿已有修改，已保留，请先在平台查看。');

export function validateChannelsInput(data) {
  if(!data||typeof data!=='object')throw new Error('视频号投稿信息无效。');
  const title=clean(data.short_title??data.title);
  if(title.length<6||title.length>16||!(/^[\p{L}\p{N}]+$/u.test(title)))throw new Error('视频号短标题需为 6～16 字，只含文字和数字。');
  if(data.original===true)throw new Error('外部选题视频不能声明原创，请保留真实出处。');
  const source=clean(data.source_url);let parsed;
  try {parsed=new URL(source);}catch {throw new Error('视频号转载需要可核实的原视频来源。');}
  if(!['https:','http:'].includes(parsed.protocol)||parsed.username||parsed.password)throw new Error('视频号素材来源需为完整网页地址。');
  if(!Array.isArray(data.tags))throw new Error('视频号话题格式无效。');
  const tags=[...new Set(data.tags.map(v=>clean(v).replace(/^#+/,'')))];
  if(tags.some(v=>!v||/[\s#＃,，]/u.test(v)))throw new Error('视频号话题请使用连续文字，不含空格和标点分隔符。');
  let text=clean(data.text);
  if(!text)throw new Error('请先准备视频号推荐文案。');
  if(!text.includes(source))text+='\n\n素材来源：'+source;
  const tagText=tags.map(v=>'#'+v).join(' ');
  const body=text+(tagText?'\n\n'+tagText:'');
  if(body.length>1000)throw new Error('视频号正文、出处和话题合计请控制在 1000 字以内。');
  const media_file=String(data.media_file||'');
  if(!String(data.mime||'').startsWith('video/')||!path.isAbsolute(media_file)||!fs.existsSync(media_file)||!fs.statSync(media_file).isFile())throw new Error('视频号需要已准备好的本机视频。');
  if(!['.mp4','.mov','.mkv','.avi','.wmv','.flv','.m4v','.webm'].includes(path.extname(media_file).toLowerCase()))throw new Error('视频号暂不支持这个视频格式。');
  const stat=fs.statSync(media_file);
  if(!stat.size)throw new Error('视频号素材文件为空。');
  const cover_file=data.cover_file?String(data.cover_file):'';
  let coverStat,coverDigest;
  if(cover_file) {
    if(!path.isAbsolute(cover_file)||!fs.existsSync(cover_file)||!fs.statSync(cover_file).isFile()||!['.jpg','.jpeg','.png','.webp'].includes(path.extname(cover_file).toLowerCase()))throw new Error('视频号封面文件不可用。');
    coverStat=fs.statSync(cover_file);if(!coverStat.size)throw new Error('视频号封面文件为空。');
    coverDigest=crypto.createHash('sha256').update(fs.readFileSync(cover_file)).digest('hex');
  }
  const label=data.ai_generated===true?'含AI生成内容':'内容为转载';
  return {title,text,body,tags,source,media_file,cover_file,coverDigest,label,ai_generated:data.ai_generated===true,
    request_hash:hash([data.draft_key||'',title,body,source,media_file,stat.size,stat.mtimeMs,cover_file,coverStat?.size,coverStat?.mtimeMs,coverDigest,label])};
}

// All state comes from rendered DOM and ordinary form values. No cookies, APIs,
// framework stores, cross-origin frame access or synthetic clicks are used.
function channelsDOM(request={mode:'inspect'}) {
  const clean=value=>String(value??'').replace(/\r\n?/g,'\n').replace(/\u00a0/g,' ').replace(/[ \t]+\n/g,'\n').trim();
  const visible=el=>{
    if(!el||!el.getBoundingClientRect)return false;
    const view=el.ownerDocument?.defaultView||window, style=view.getComputedStyle(el),rect=el.getBoundingClientRect();
    if(style.display==='none'||style.visibility==='hidden'||!rect.width||!rect.height)return false;
    const root=el.getRootNode?.();return !root?.host||visible(root.host);
  };
  const roots=[],seen=new Set();
  function collect(root) {
    if(!root||seen.has(root))return;seen.add(root);roots.push(root);
    for(const el of root.querySelectorAll('*')) {
      if(el.shadowRoot&&visible(el))collect(el.shadowRoot);
      if(el.tagName==='IFRAME'&&visible(el))try {if(el.contentDocument)collect(el.contentDocument);}catch {}
    }
  }
  collect(document);
  const all=selector=>[...new Set(roots.flatMap(root=>[...root.querySelectorAll(selector)]))];
  const shown=selector=>all(selector).filter(visible);
  const one=selector=>{const values=shown(selector);return values.length===1?values[0]:null;};
  const ownText=el=>clean(el?.innerText??el?.textContent);
  const editable=el=>el?.closest?.('[contenteditable],textarea,input');
  const mark=(name,el)=>{
    for(const old of all('[data-xpicks-channels-'+name+']'))old.removeAttribute('data-xpicks-channels-'+name);
    if(el)el.setAttribute('data-xpicks-channels-'+name,'true');return !!el;
  };
  const enabled=el=>!!el&&!el.disabled&&el.getAttribute('aria-disabled')!=='true'&&!/(?:^|[-_\s])disabled(?:$|[-_\s])/.test(String(el.className));
  const leafExact=(text,selector='button,[role=button],label,span,div,a')=>{
    const nodes=shown(selector).filter(el=>!editable(el)&&ownText(el)===text);
    return nodes.filter(el=>!nodes.some(child=>child!==el&&el.contains(child)));
  };
  if(request.mode==='token') {
    document.documentElement.setAttribute('data-xpicks-channels-token',request.token);return true;
  }
  if(request.mode==='choice') {
    const nodes=leafExact(request.text);
    return mark('choice',nodes.length===1?nodes[0]:null);
  }
  const dialogs=shown('div.weui-desktop-dialog,[role=dialog],div.common-dialog');
  const dialogOwnText=el=>{
    const copy=el.cloneNode(true);copy.querySelectorAll('div.weui-desktop-dialog,[role=dialog],div.common-dialog').forEach(child=>child.remove());
    return clean(copy.textContent);
  };
  const coverDialogs=dialogs.filter(el=>/编辑分享卡片|编辑视频号动态封面|编辑动态封面|编辑个人主页卡片|编辑封面/.test(dialogOwnText(el)));
  const cropDialogs=dialogs.filter(el=>/裁剪封面图|裁剪封面|裁剪图片/.test(dialogOwnText(el)));
  const coverSlots={
    landscape:one('div.horizon-cover-wrap,div.horizontal-cover-wrap'),
    portrait:one('div.vertical-cover-wrap'),
  };
  const preview=el=>{
    if(!el)return {signature:'',loaded:false};
    const images=[...el.querySelectorAll('img')].filter(visible);
    const frameVisible=image=>{
      const view=image.ownerDocument.defaultView, style=view.getComputedStyle(image), rect=image.getBoundingClientRect();
      if(style.objectFit==='cover'||style.clipPath!=='none'||style.transform!=='none')return false;
      const ratio=image.naturalWidth/image.naturalHeight, rendered=rect.width/rect.height;
      if(style.objectFit!=='contain'&&Math.abs(ratio-rendered)>.02)return false;
      for(let parent=image.parentElement;parent&&parent!==el.parentElement;parent=parent.parentElement) {
        const ps=view.getComputedStyle(parent),pr=parent.getBoundingClientRect();
        if(/hidden|clip|scroll|auto/.test(ps.overflow+ps.overflowX+ps.overflowY)
          &&(rect.left<pr.left-1||rect.top<pr.top-1||rect.right>pr.right+1||rect.bottom>pr.bottom+1))return false;
      }
      return true;
    };
    return {signature:images.map(image=>image.currentSrc||image.src||'').filter(Boolean).join('|'),
      source:images.length===1?(images[0].currentSrc||images[0].src||''):'',
      completeFrame:images.length===1&&frameVisible(images[0]),
      loaded:images.length>0&&images.every(image=>image.complete&&image.naturalWidth>=32&&image.naturalHeight>=32)};
  };
  if(request.mode==='coverEntry') {
    const slot=coverSlots[request.slot];
    if(!slot||dialogs.length)return false;
    const surfaces=[...slot.querySelectorAll('.horizon-img-wrap,.vertical-img-wrap')].filter(visible);
    return mark('cover-entry',surfaces.length===1?surfaces[0]:slot);
  }
  if(request.mode==='coverFile') {
    if(coverDialogs.length!==1||cropDialogs.length)return false;
    const candidates=[...coverDialogs[0].querySelectorAll('input[type=file]')].filter(el=>{
      const panel=el.closest('.single-cover-uploader-wrap')||el.parentElement;
      return visible(panel)&&(!el.accept||/image|png|jpe?g|webp/i.test(el.accept));
    });
    // Never clear an already selected file; it may belong to a human edit.
    return mark('cover-file',candidates.length===1&&!candidates[0].files?.length?candidates[0]:null);
  }
  if(request.mode==='coverConfirm') {
    const pool=request.crop?cropDialogs:coverDialogs;
    if(pool.length!==1)return false;
    const dialog=pool[0],image=preview(dialog);
    if(!image.loaded||shown('[aria-busy=true],.uploading-wrap,.uploading-status-wrap,.primary-loading,.loading-wrap').some(el=>dialog.contains(el)))return false;
    const candidates=[...dialog.querySelectorAll('button')].filter(el=>visible(el)&&enabled(el)
      &&el.closest('div.weui-desktop-dialog,[role=dialog],div.common-dialog')===dialog
      &&/^(确定|确认|完成|保存)$/.test(ownText(el)));
    return mark('cover-confirm',candidates.length===1?candidates[0]:null);
  }
  const title=one('input[placeholder="填写短标题有机会获得更多流量"]');
  const editor=one('div.input-editor[contenteditable=true]');
  mark('title',title);mark('editor',editor);
  const entries=shown('button.weui-desktop-btn').filter(el=>ownText(el)==='发表视频'&&enabled(el));
  mark('entry',entries.length===1?entries[0]:null);
  const uploadInputs=all('input[type=file]').filter(el=>{
    const accept=(el.accept||'').toLowerCase(),parent=el.parentElement;
    return visible(parent)&&!el.closest('div.weui-desktop-dialog,[role=dialog],div.common-dialog')
      &&(/video|\.mp4/.test(accept)||!accept);
  });
  mark('upload',uploadInputs.length===1?uploadInputs[0]:null);
  const submits=shown('div.form-btns button').filter(el=>ownText(el)==='发表');
  const submit=submits.length===1?submits[0]:null;mark('publish',submit);
  const bodies=roots.map(root=>clean(root.body?.innerText||root.textContent)).join('\n');
  const hasEditor=!!title&&!!editor;
  const isChannels=location.hostname==='channels.weixin.qq.com';
  const login=/\/login(?:\.html)?/.test(location.pathname)
    ||shown('iframe').some(el=>/open\.weixin\.qq\.com\/connect\/qrconnect/.test(el.src))
    ||(!hasEditor&&!entries.length&&/微信扫码登录|扫码登录|请使用微信扫描二维码登录/.test(bodies));
  const challenge=dialogs.some(el=>/实名验证|实名认证|安全验证|请完成验证|验证码/.test(ownText(el)))
    ||shown('iframe').some(el=>/captcha|security\.|verify/i.test(el.src));
  const errors=shown('[role=alert],.weui-desktop-toast,.weui-desktop-form__tips,.status-msg.error,.error-msg')
    .map(ownText).filter(text=>/上传失败|发表失败|发布失败|异常|超出|不能为空|不支持|请填写|长度不符/.test(text));
  const mediaNodes=shown('div.media-status-content'),videos=shown('video');
  const selectedFiles=uploadInputs.flatMap(el=>[...(el.files||[])].map(f=>({name:f.name,size:f.size,lastModified:f.lastModified})));
  const mediaText=mediaNodes.map(ownText).join('\n');
  const busy=/上传中|处理中|转码中|正在上传|正在处理|等待上传/.test(mediaText)||mediaNodes.some(el=>el.querySelector('[aria-busy=true]'));
  const mediaPresent=selectedFiles.length>0||mediaNodes.length>0||videos.some(v=>v.currentSrc||v.src);
  const covers=Object.fromEntries(Object.entries(coverSlots).map(([name,el])=>[name,preview(el)]));
  const readyEvidence=/上传成功|上传完成|处理完成/.test(mediaText)||videos.some(v=>v.readyState>=2)
    ||Object.values(covers).some(p=>p.loaded);
  const mediaReady=hasEditor&&mediaPresent&&readyEvidence&&!busy&&!errors.length;
  const mediaSignature=JSON.stringify([selectedFiles,videos.map(v=>v.currentSrc||v.src||''),mediaNodes.length]);
  const checked=el=>el?.matches?.('input')?!!el.checked:
    el?.getAttribute?.('aria-checked')==='true'||!!el?.querySelector?.('input:checked')||/(?:^|\s)(?:is-)?(?:checked|selected)(?:\s|$)/.test(String(el?.className||''));
  const controlLabel=el=>clean(el.getAttribute('aria-label')||el.closest('label')?.innerText||el.parentElement?.innerText);
  const controls=shown('input[type=checkbox],input[type=radio],[role=checkbox],[role=radio],[role=switch]');
  // Native inputs may be visually hidden inside their visible label.
  for(const el of all('input[type=checkbox],input[type=radio]'))if(!controls.includes(el)&&visible(el.closest('label')))controls.push(el);
  const originals=controls.filter(el=>/声明原创/.test(controlLabel(el)));
  const original=originals.length?originals.some(checked)?'yes':'no':'unknown';
  const scheduleControls=controls.filter(el=>/定时|立即发表|立即发布|立即发送/.test(controlLabel(el)));
  const dateInputs=shown('input[placeholder*="发表时间"],input[placeholder*="请选择时间"],input[type=datetime-local]');
  const scheduled=dateInputs.some(el=>clean(el.value))||scheduleControls.some(el=>/定时/.test(controlLabel(el))&&checked(el));
  const immediate=scheduleControls.some(el=>/立即/.test(controlLabel(el))&&checked(el))
    ||(scheduleControls.some(el=>/定时/.test(controlLabel(el)))&&!scheduled);
  const schedule=scheduled?'scheduled':immediate?'immediate':'unknown';
  const visibilityNodes=shown('[role=combobox],select,.weui-desktop-dropdown__selected,.weui-desktop-dropdown__switch')
    .filter(el=>/公开|所有人可见|仅自己|私密|朋友可见|部分可见/.test(ownText(el)||el.value));
  const selectedVisibility=visibilityNodes.map(el=>clean(el.value||ownText(el))).join('|');
  const visibility=/仅自己|私密|朋友可见|部分可见/.test(selectedVisibility)?'restricted':
    /公开|所有人可见/.test(selectedVisibility)?'public':'unknown';
  const labelNodes=shown('span,div').filter(el=>!editable(el)&&/^(含AI生成内容|内容为转载)$/.test(ownText(el))
    &&!el.closest('.option-list-wrap,.option-item,[role=listbox],[role=option],.weui-desktop-dropdown__list'));
  const labels=[...new Set(labelNodes.map(ownText))];
  const contentLabel=labels.length===1?labels[0]:'';
  const settings=controls.map(el=>[el.name||controlLabel(el),checked(el)])
    .concat(shown('select,input[type=datetime-local],input[placeholder*="发表时间"],input[placeholder*="请选择时间"]').map(el=>[el.name||el.placeholder||controlLabel(el),clean(el.value)]));
  const settingsSignature=JSON.stringify([original,schedule,visibility,settings]);
  const successNodes=shown('[role=status],[role=alert],.success-title,.success-msg,.result-title,.weui-desktop-msg__title')
    .filter(el=>!editable(el)&&/^(发表成功|发布成功|已发表)[！!。.\s]*$/.test(ownText(el)));
  const success=successNodes.length>0;
  const receiptScope=successNodes[0]?.closest('.weui-desktop-msg,.publish-success,.post-success,[role=dialog]')||null;
  const receiptTitle=clean(receiptScope?.querySelector('.post-title,.title-text,.video-title')?.textContent);
  const receiptLink=receiptScope?[...receiptScope.querySelectorAll('a[href]')].find(el=>/^https:\/\/channels\.weixin\.qq\.com\//.test(el.href))?.href||'':'';
  const receiptSignature=success?JSON.stringify([location.href,successNodes.map(ownText),receiptTitle,receiptLink]):'';
  const unknownDialogs=dialogs.filter(el=>!coverDialogs.includes(el)&&!cropDialogs.includes(el));
  const state={url:location.href,isChannels,login,challenge,hasEntry:entries.length===1,hasUpload:uploadInputs.length===1,
    hasTitle:!!title,hasEditor:!!editor,title:clean(title?.value),text:clean(editor?.innerText),
    token:document.documentElement.getAttribute('data-xpicks-channels-token')||'',
    mediaPresent,mediaReady,mediaSignature,fileNames:selectedFiles.map(f=>f.name),uploadBusy:busy,
    contentLabel,original,schedule,visibility,settingsSignature,covers,coverSignature:JSON.stringify(covers),
    coverSlots:Object.fromEntries(Object.entries(coverSlots).map(([name,el])=>[name,!!el])),
    coverOpen:coverDialogs.length>0,cropOpen:cropDialogs.length>0,
    coverDialogPreview:coverDialogs.length===1?preview(coverDialogs[0]):{signature:'',loaded:false},
    blockedDialog:unknownDialogs.length>0,submitEnabled:enabled(submit),errors,
    success,receiptTitle,receiptLink,receiptSignature};
  if(request.mode==='waitMedia')return state.mediaReady||login||challenge||errors.length>0||state.blockedDialog;
  if(request.mode==='waitHome')return state.hasEntry||state.hasUpload||hasEditor||login||challenge||state.blockedDialog;
  if(request.mode==='waitEditor')return state.hasUpload||hasEditor||login||challenge||state.blockedDialog;
  if(request.mode==='waitReceipt')return success||login||challenge||errors.length>0;
  if(request.mode==='waitCover')return state.coverOpen||state.cropOpen||state.blockedDialog;
  if(request.mode==='waitCoverPreview')return state.cropOpen||state.coverDialogPreview.loaded||state.blockedDialog;
  if(request.mode==='waitCoverClosed')return !state.coverOpen&&!state.cropOpen;
  return state;
}
export const inspectChannels=page=>page.evaluate(channelsDOM,{mode:'inspect'});
const fields=['title','text','contentLabel','original','schedule','visibility','settingsSignature','mediaSignature','coverSignature'];
const snapshot=state=>Object.fromEntries(fields.map(key=>[key,state[key]]));
function unchanged(state,draft,except=[]) {
  const old=draft.channels?.last;
  return !!old&&state.token===draft.token&&fields.filter(key=>!except.includes(key)).every(key=>state[key]===old[key]);
}
async function checkpoint(ctx,state) {if(state)ctx.draft.channels.last=snapshot(state);await ctx.saveDraft();}
async function wait(page,mode,timeout=20000) {await page.waitForFunction(channelsDOM,{mode},{timeout}).catch(()=>{});return inspectChannels(page);}
const pauseForState=state=>state.login?result('login','请先登录视频号助手。'):
  state.challenge?result('user_editing','视频号需要身份或安全验证，请在任务 Space 完成。'):
  state.blockedDialog?result('user_editing','视频号有待处理的页面提示，草稿已保留。'):null;
async function choose(page,text) {
  if(!await page.evaluate(channelsDOM,{mode:'choice',text}))return false;
  await page.click(CHANNELS_SELECTORS.choice);return true;
}
async function put(ctx,selector,value,kind) {
  const before=await inspectChannels(ctx.page);
  if(!unchanged(before,ctx.draft)||pauseForState(before))return false;
  if(kind==='text'){await ctx.page.focus(selector);await ctx.page.keyboard.paste({text:value});}
  else await ctx.page.fill(selector,value);
  const after=await inspectChannels(ctx.page);
  if(after[kind]!==value||!unchanged(after,ctx.draft,[kind]))return false;
  await checkpoint(ctx,after);return true;
}
function settingsReady(state) {return state.original==='no'&&state.schedule==='immediate'&&state.visibility==='public';}
function coversReady(state,input,draft) {
  return !!input.cover_file&&draft.channels?.covers_done?.landscape&&draft.channels?.covers_done?.portrait
    &&state.covers.landscape.loaded&&state.covers.portrait.loaded;
}
function fullImageMatches(preview,input) {
  // Until a live cover editor has been verified, only a complete displayed
  // data image whose bytes match our file is proof. A blob URL, a crop preview,
  // or a different image needs human review; ratios alone are not evidence.
  if(!preview?.completeFrame||!preview.loaded||!input.coverDigest)return false;
  const match=/^data:image\/[a-z0-9.+-]+;base64,([A-Za-z0-9+/=\s]+)$/i.exec(preview.source||'');
  return !!match&&crypto.createHash('sha256').update(Buffer.from(match[1],'base64')).digest('hex')===input.coverDigest;
}
async function applyCovers(input,ctx) {
  const {page,draft}=ctx;
  if(!input.cover_file)return result('user_editing','视频号尚未设置选题封面，请在平台核对横版、竖版封面。');
  for(const slot of ['landscape','portrait']) {
    let state=await inspectChannels(page);
    if(!unchanged(state,draft))return preserved();
    if(draft.channels.covers_done?.[slot])continue;
    if(draft.channels.cover_in_progress)return result('user_editing','封面操作尚待核对，请保留当前页面完成确认。');
    if(!state.coverSlots[slot]||state.coverOpen||state.cropOpen)return result('user_editing','未能核对视频号封面控件，请在平台确认选题封面。');
    const before=state.covers[slot].signature;
    if(!await page.evaluate(channelsDOM,{mode:'coverEntry',slot}))return result('user_editing','未找到唯一的封面入口，请在平台查看。');
    draft.channels.cover_in_progress={slot,before,stage:'opening'};await checkpoint(ctx);
    await page.click(CHANNELS_SELECTORS.coverEntry);
    state=await wait(page,'waitCover',10000);
    if(pauseForState(state))return pauseForState(state);
    if(!state.coverOpen||!await page.evaluate(channelsDOM,{mode:'coverFile'}))return result('user_editing','视频号封面编辑器需要核对，尚未替换封面。');
    draft.channels.cover_in_progress.stage='uploading';await checkpoint(ctx);
    await page.setInputFiles(CHANNELS_SELECTORS.coverFile,[input.cover_file]);
    state=await wait(page,'waitCoverPreview',25000);
    if(pauseForState(state))return pauseForState(state);
    if(state.cropOpen)return result('user_editing','视频号需要裁剪封面，请先核对主体和原作者署名是否完整，尚未自动确认。');
    if(!fullImageMatches(state.coverDialogPreview,input))return result('user_editing','尚未核实封面完整展示，请在视频号核对，未自动裁剪或保存。');
    if(!state.coverOpen||!state.coverDialogPreview.loaded||state.coverDialogPreview.signature===before
      ||!await page.evaluate(channelsDOM,{mode:'coverConfirm',crop:false}))return result('user_editing','封面预览尚未确认，未保存为选题封面。');
    if(!unchanged(state,draft,['coverSignature']))return preserved();
    draft.channels.cover_in_progress.stage='saving';await checkpoint(ctx);
    await page.click(CHANNELS_SELECTORS.coverConfirm);
    state=await wait(page,'waitCoverClosed',10000);
    if(state.coverOpen||state.cropOpen||!state.covers[slot].loaded||!state.covers[slot].signature
      ||state.covers[slot].signature===before||!unchanged(state,draft,['coverSignature']))return result('user_editing','尚未核对已保存的封面，请在视频号查看。');
    draft.channels.covers_done||={};draft.channels.covers_done[slot]=true;
    delete draft.channels.cover_in_progress;await checkpoint(ctx,state);
  }
  return null;
}
async function confirmSubmission(ctx) {
  try {
    const state=await inspectChannels(ctx.page),job=ctx.draft.channels;
    // An unrelated home page, disappearing button or an old toast is not proof.
    const fresh=state.success&&state.receiptSignature&&state.receiptSignature!==job?.before_receipt;
    const matched=state.receiptTitle?state.receiptTitle===job?.expected_title:
      state.token===ctx.draft.token&&state.url===job?.submission_url&&!state.hasEditor;
    if(state.isChannels&&fresh&&matched&&job?.submission_url) {
      ctx.draft.published=true;ctx.draft.ready=false;
      ctx.draft.url=state.receiptLink||CHANNELS_REVIEW_URL;await ctx.saveDraft();
      return result('published','已提交视频号，审核结果可在平台查看。',ctx.draft.url);
    }
  }catch {}
  return result('uncertain','视频号发表结果待核对，请到平台检查，系统不会重复提交。');
}
export async function prepareChannels(data,ctx) {
  const {page,draft}=ctx;
  if(!page||!draft||typeof ctx.saveDraft!=='function')throw new Error('视频号适配器缺少草稿上下文。');
  if(draft.published)return result('published',null,draft.url);
  if(draft.submission_started)return confirmSubmission(ctx);
  let input;
  try {input=validateChannelsInput(data);}catch(error){return result('error',error.message);}
  try {
    let state=await inspectChannels(page);
    if(state.url==='about:blank') {await page.goto(CHANNELS_ENTRY_URL);state=await wait(page,'waitHome',20000);}
    if(pauseForState(state))return pauseForState(state);
    if(!state.isChannels)return preserved();
    if(draft.channels?.request_hash&&draft.channels.request_hash!==input.request_hash)return preserved();
    if(draft.channels) {
      if(draft.channels.upload_started&&!draft.channels.media_recorded) {
        const autoTitle=path.basename(input.media_file,path.extname(input.media_file));
        if(state.token!==draft.token||state.text!==(draft.channels.last?.text||'')
          ||state.title!==(draft.channels.last?.title||'')&&state.title!==autoTitle
          ||state.contentLabel&&state.contentLabel!==draft.channels.last?.contentLabel)return preserved();
      } else if(!unchanged(state,draft))return preserved();
    } else {
      if(state.title||state.text||state.mediaPresent||state.coverOpen||state.cropOpen||state.contentLabel||state.original==='yes'||state.schedule==='scheduled'||state.visibility==='restricted')return preserved();
      if(!state.hasUpload&&!state.hasEntry)return result('user_editing','视频号投稿入口暂未就绪，请在平台查看。');
      draft.token||=crypto.randomBytes(16).toString('hex');
      draft.channels={request_hash:input.request_hash,expected_title:input.title};
      draft.ready=false;
      await page.evaluate(channelsDOM,{mode:'token',token:draft.token});state.token=draft.token;
      await checkpoint(ctx,state);
    }
    if(draft.ready) {
      if(state.mediaReady&&state.submitEnabled&&!state.errors.length&&settingsReady(state)&&coversReady(state,input,draft)&&state.contentLabel===input.label)return result('ready');
      return result('user_editing','视频号草稿还需核对，请在平台查看。');
    }
    if(!state.hasUpload&&!state.hasEditor) {
      if(!state.hasEntry)return result('user_editing','视频号发表视频入口暂未就绪。');
      await page.click(CHANNELS_SELECTORS.entry);state=await wait(page,'waitEditor',25000);
      if(pauseForState(state))return pauseForState(state);
      if(state.title||state.text||state.mediaPresent||!state.hasUpload)return preserved();
      // Client navigation can replace the root document, but only this empty editor
      // reached by our recorded entry action may receive the ownership marker.
      await page.evaluate(channelsDOM,{mode:'token',token:draft.token});state.token=draft.token;
      await checkpoint(ctx,state);
    }
    if(!draft.channels.upload_started) {
      if(!unchanged(state,draft)||!state.hasUpload)return preserved();
      draft.channels.upload_started=true;await checkpoint(ctx);
      await page.setInputFiles(CHANNELS_SELECTORS.upload,[input.media_file]);
    }
    state=await wait(page,'waitMedia',50000);
    if(pauseForState(state))return pauseForState(state);
    if(state.errors.length)return result('user_editing',state.errors[0]);
    if(!state.mediaReady)return result('user_editing','视频号仍在处理素材，已保留进度，请稍后继续。');
    if(!draft.channels.media_recorded) {
      const autoTitle=path.basename(input.media_file,path.extname(input.media_file));
      if(state.token!==draft.token||state.text||state.title&&state.title!==autoTitle
        ||state.fileNames.length&&!state.fileNames.includes(path.basename(input.media_file)))return preserved();
      if(!settingsReady(state))return result('user_editing','请核对视频号的原创声明、公开范围与发表时间，尚未改动这些设置。');
      draft.channels.media_recorded=true;await checkpoint(ctx,state);
    } else if(!unchanged(state,draft))return preserved();
    if(!draft.channels.title_done) {
      if(!await put(ctx,CHANNELS_SELECTORS.title,input.title,'title'))return preserved();
      draft.channels.title_done=true;await checkpoint(ctx);
    }
    if(!draft.channels.body_done) {
      if(!await put(ctx,CHANNELS_SELECTORS.editor,input.body,'text'))return preserved();
      draft.channels.body_done=true;await checkpoint(ctx);
    }
    state=await inspectChannels(page);
    if(!unchanged(state,draft))return preserved();
    if(state.contentLabel!==input.label) {
      if(state.contentLabel)return preserved();
      if(!await choose(page,'选择视频标注')||!await choose(page,input.label))return result('user_editing','请在视频号核对“'+input.label+'”标注，外部素材不能声明原创。');
      state=await inspectChannels(page);
      if(state.contentLabel!==input.label||!unchanged(state,draft,['contentLabel']))return preserved();
      await checkpoint(ctx,state);
    }
    const coverResult=await applyCovers(input,ctx);if(coverResult)return coverResult;
    state=await inspectChannels(page);
    if(pauseForState(state))return pauseForState(state);
    if(!unchanged(state,draft)||state.text!==input.body||state.title!==input.title)return preserved();
    if(state.errors.length||!state.mediaReady||state.uploadBusy||!state.submitEnabled||!settingsReady(state)||!coversReady(state,input,draft)
       ||state.coverOpen||state.cropOpen||state.contentLabel!==input.label)return result('user_editing',state.errors[0]||'视频号草稿尚未就绪，请在平台查看。');
    draft.ready=true;await checkpoint(ctx,state);return result('ready');
  }catch(error){return result(human(error)||draft.channels?'user_editing':'error',error?.message||'视频号备稿尚未完成，已保留进度。');}
}
export async function publishChannels(data,ctx) {
  if(data?.confirm_publish!==true)return result('error','请在选题工具明确确认发布到视频号。');
  const {page,draft}=ctx;
  if(draft.published)return result('published',null,draft.url);
  if(draft.submission_started)return confirmSubmission(ctx);
  try {
    const input=validateChannelsInput(data),state=await inspectChannels(page);
    if(pauseForState(state))return pauseForState(state);
    if(!draft.ready||draft.channels?.request_hash!==input.request_hash)return result('error','请先准备视频号草稿。');
    if(!state.isChannels||!unchanged(state,draft)||state.success)return preserved();
    if(!state.mediaReady||state.uploadBusy||!state.submitEnabled||state.coverOpen||state.cropOpen||state.errors.length
      ||!settingsReady(state)||!coversReady(state,input,draft)||state.contentLabel!==input.label
      ||state.title!==input.title||state.text!==input.body)return result('user_editing',state.errors[0]||'视频号草稿尚未通过核对，暂未提交。');
    draft.submission_started=true;draft.submission_started_at=new Date().toISOString();
    draft.channels.submission_url=state.url;draft.channels.before_receipt=state.receiptSignature;
    await ctx.saveDraft(); // Must durably succeed before the only final click.
    await page.click(CHANNELS_SELECTORS.publish);
    await wait(page,'waitReceipt',25000);
    return confirmSubmission(ctx);
  }catch(error) {
    if(draft.submission_started)return result('uncertain','视频号发表结果待核对，请到平台检查，系统不会重复提交。');
    return result(human(error)?'user_editing':'error',error?.message||'视频号发表前检查失败，尚未提交。');
  }
}
