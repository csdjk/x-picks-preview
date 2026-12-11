// Bilibili Creator adapter. The caller owns the task Space and durable job.
// Only explicit publish calls can submit. External curated footage is always a repost.
// Native creation-statement, Quill, tag and progress controls verified on 2026-12-10.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {setTimeout as sleep} from 'node:timers/promises';

export const BILIBILI_ENTRY_URL = 'https://member.bilibili.com/platform/upload/video/frame';
export const BILIBILI_REVIEW_URL = 'https://member.bilibili.com/platform/upload-manager/article';
export const BILIBILI_SELECTORS = Object.freeze({
  upload: '.bcc-upload-wrapper input[type=file][accept*=".mp4"]',
  title: 'input[placeholder*="标题"]',
  editor: '.archive-info-editor[editor_id="desc_at_editor"] .ql-editor[contenteditable=true],textarea[placeholder*="简介"],textarea[placeholder*="描述"],[contenteditable=true][data-placeholder*="简介"]',
  tags: 'input[placeholder*="标签"]',
  source: 'input[placeholder*="转载"],input[placeholder*="来源"]',
  statement: '.creation-statement-container input[placeholder*="创作声明"]',
  category: '.video-human-type .select-controller',
  coverFile: '.cover-editor .cover-upload input[type=file][accept*="image"]',
  publish: '[data-xpicks-bilibili-publish="true"]',
});
const clean = value => String(value || '').replace(/\r\n?/g, '\n').replace(/\u00a0/g, ' ').replace(/[ \t]+\n/g, '\n').trim();
const hash = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
const answer = (state, message, url) => ({state, ...(message ? {message} : {}), ...(url ? {url} : {})});
const editing = () => answer('user_editing', 'B 站草稿已有修改，已保留，请先在平台查看。');
const workspaceInterrupted = error => /通知权限|浏览器权限|permission.?prompt|browser.{0,30}permission|EGO_.*(?:CONTROL|USER|INACTIVE)|user.?control|control.{0,20}(?:user|lost)|控制权|手动接管|space.*(?:inactive|unassigned)/i.test(String(error?.message || error || ''));
const interruption = error => workspaceInterrupted(error) ? {workspace_blocked:true,control_required:true} : {};
const ordinaryTimeout = error => { if (workspaceInterrupted(error)) throw error; };
const human = error => /user.?control|permission prompt|inactive|unassigned|验证码|安全验证|通知权限|用户接管/i.test(error?.message || '');

export function validateBilibiliInput(data) {
  if (!data || typeof data !== 'object') throw new Error('B 站投稿信息无效。');
  const title = clean(data.title), text = clean(data.text);
  if (!title || title.includes('\n') || title.length > 80) throw new Error('B 站标题需为 1～80 字。');
  if (text.length > 2000) throw new Error('B 站简介请控制在 2000 字以内。');
  if (!Array.isArray(data.tags)) throw new Error('B 站需要至少一个标签。');
  const tags = [...new Set(data.tags.map(t => clean(t).replace(/^#+/, '')))];
  if (!tags.length || tags.length > 10 || tags.some(t => !t || t.length > 20 || /[\s,#＃]/u.test(t))) throw new Error('B 站需 1～10 个标签，每个不超过 20 字。');
  if (data.original === true) throw new Error('当前选题的外部视频按转载准备，请保留原作者来源。');
  const source = clean(data.source_url);
  let sourceURL;
  try { sourceURL = new URL(source); } catch { throw new Error('B 站转载需要可核实的原视频来源。'); }
  if (!['https:', 'http:'].includes(sourceURL.protocol) || sourceURL.username || sourceURL.password || source.length > 200) throw new Error('B 站转载来源需为不超过 200 字的完整网页地址。');
  const media_file = String(data.media_file || '');
  if (!String(data.mime || '').startsWith('video/') || !path.isAbsolute(media_file)
      || !fs.existsSync(media_file) || !fs.statSync(media_file).isFile()) throw new Error('B 站需要已准备好的本机视频。');
  if (!['.mp4', '.mov', '.mkv', '.avi', '.flv', '.webm', '.wmv', '.m4v', '.ts'].includes(path.extname(media_file).toLowerCase())) throw new Error('B 站暂不支持这个视频格式。');
  const stat = fs.statSync(media_file);
  if (!stat.size || stat.size > 16 * 1024 ** 3) throw new Error('B 站视频需小于 16 GB。');
  const cover_file = data.cover_file ? String(data.cover_file) : '';
  if (cover_file && (!path.isAbsolute(cover_file) || !fs.existsSync(cover_file) || !fs.statSync(cover_file).isFile()
    || !['.jpg', '.jpeg', '.png', '.webp'].includes(path.extname(cover_file).toLowerCase()))) throw new Error('B 站封面文件不可用。');
  const game = tags.some(t => /游戏|game/i.test(t));
  const category = game ? '单机游戏' : '计算机技术';
  const nativeCategory = game ? '游戏' : data.ai_generated === true || /(?:\bAI\b|人工智能|大模型|机器学习)/i.test([title,...tags].join(' ')) ? '人工智能' : '科技数码';
  const cover_file_horizontal = data.cover_file_horizontal ? String(data.cover_file_horizontal) : '';
  let cover_layout = null;
  if (cover_file_horizontal) {
    const manifest = data.cover_layout;
    if (!cover_file || !path.isAbsolute(cover_file_horizontal) || !fs.existsSync(cover_file_horizontal)
      || !fs.statSync(cover_file_horizontal).isFile() || path.extname(cover_file_horizontal).toLowerCase() !== '.png') {
      throw new Error('B 站双比例封面文件不可用，请重新准备。');
    }
    const bytes=fs.readFileSync(cover_file_horizontal),sourceBytes=fs.readFileSync(cover_file);
    if(bytes.length<24||bytes.subarray(0,8).toString('hex')!=='89504e470d0a1a0a')throw new Error('B 站双比例封面格式无效。');
    const width=bytes.readUInt32BE(16),height=bytes.readUInt32BE(20);
    const sha256=crypto.createHash('sha256').update(bytes).digest('hex');
    const source_sha256=crypto.createHash('sha256').update(sourceBytes).digest('hex');
    if(manifest?.kind!=='bilibili-shared-4x3-16x9-v1'||manifest.width!==width||manifest.height!==height
      ||manifest.sha256!==sha256||manifest.source_sha256!==source_sha256||!width||!height||width*3!==height*4
      ||width%16!==0||height%12!==0)throw new Error('B 站双比例封面校验失败，请重新准备素材。');
    cover_layout={kind:manifest.kind,width,height,sha256,source_sha256};
  }
  const legacyParts=[data.draft_key || '',title,text,tags,source,media_file,stat.size,stat.mtimeMs,cover_file,data.ai_generated === true];
  return {title, text, tags, source, media_file, cover_file, cover_file_horizontal,cover_layout,category,nativeCategory,
    source_in_caption:data.source_in_caption!==false,ai_generated: data.ai_generated === true,
    legacy_request_hash:hash(legacyParts),request_hash:cover_layout?hash([...legacyParts,cover_file_horizontal,cover_layout]):hash(legacyParts)};
}

export async function inspectBilibili(page) {
  return page.evaluate(() => {
    const clean = text => String(text || '').replace(/\r\n?/g, '\n').replace(/\u200b/g, '').replace(/\u00a0/g, ' ').replace(/[ \t]+\n/g, '\n').trim();
    const visible = e => !!e && getComputedStyle(e).display !== 'none' && getComputedStyle(e).visibility !== 'hidden'
      && e.getBoundingClientRect().width > 0 && e.getBoundingClientRect().height > 0;
    const one = selectors => {
      const nodes = [...document.querySelectorAll(selectors)].filter(visible);
      return nodes.length === 1 ? nodes[0] : null;
    };
    const title = one('input[placeholder*="标题"]');
    const nativeEditor = one('.archive-info-editor[editor_id="desc_at_editor"] .ql-editor[contenteditable=true]');
    const editor = nativeEditor || one('textarea[placeholder*="简介"],textarea[placeholder*="描述"],[contenteditable=true][data-placeholder*="简介"]');
    const source = one('input[placeholder*="转载"],input[placeholder*="来源"]');
    const tagInput = one('#tag-container input[placeholder*="标签"]') || one('input[placeholder*="标签"]');
    const statementInput = one('.creation-statement-container input[placeholder*="创作声明"]');
    const statement = clean(statementInput?.value);
    const statementOptions=[...document.querySelectorAll('.creation-statement-container .bcc-option')]
      .filter(visible).map(el=>clean(el.innerText||el.textContent));
    const body = document.body.innerText || '';
    const isCreator = location.hostname === 'member.bilibili.com';
    const login = /passport\.bilibili\.com/.test(location.hostname) || (!document.querySelector('.bcc-upload-wrapper') && !title && /扫码登录|密码登录|短信登录/.test(body));
    const challenge = /请完成安全验证|请完成验证|滑动滑块|点击完成验证|安全校验/.test(body);
    const errors = [...document.querySelectorAll('[role=alert],.bcc-message,.bcc-form-item-error,.error-text')].filter(visible)
      .map(e => clean(e.innerText)).filter(t => /失败|错误|异常|超出|不支持|必填|不能为空|至少|请填写/.test(t));
    // The native .file-item exists already at 0%. Its presence is not an upload receipt.
    const itemNodes = [...document.querySelectorAll('.upload-file-item,.file-item,.video-item')].filter(visible);
    const videoItems = itemNodes.filter(e => !itemNodes.some(parent => parent !== e && parent.contains(e)));
    const fileNames = videoItems.map(e => clean(e.querySelector('.file-item-content .title-text,.file-name,.filename,.name')?.textContent || '')).filter(Boolean);
    const uploadText = videoItems.map(e => e.innerText).join('\n');
    const uploadFailed = /上传失败|上传出错|转码失败/.test(uploadText);
    const progressPending = videoItems.some(e => [...e.querySelectorAll('.progress-text,[role=progressbar]')].some(n => {
      const value = n.getAttribute('aria-valuenow') || clean(n.textContent).replace(/%$/, '');
      return /^\d+(?:\.\d+)?$/.test(value) && Number(value) < 100;
    }) || !!e.querySelector('.file-item-content-progress-inner.pending'));
    const uploadBusy = progressPending || /上传中|转码中|处理中|等待上传|已经上传：|当前速度：|剩余时间：/.test(uploadText);
    const uploadComplete = videoItems.length === 1 && videoItems.every(e => /上传完成|上传成功/.test(e.innerText || '')
      || !!e.querySelector('.file-item-content-progress-inner.success'));
    if (uploadFailed) errors.push('B 站视频上传失败，请在原草稿重试。');
    const video = document.querySelector('video');
    const tagRoot = document.querySelector('#tag-container .tag-pre-wrp');
    const tagNodes = tagRoot ? [...tagRoot.querySelectorAll('.label-item-v2-content,.tag-item .tag-text,.tag-item .label,.tag-item .tag-name')]
      : [...document.querySelectorAll('.tag-item .tag-text,.tag-item .label,.tag-item .tag-name')];
    const tags = tagNodes.filter(visible).map(e => clean(e.textContent).replace(/^#/, '')).filter(Boolean);
    const checked = e => !!e && (e.querySelector('input:checked,.check-radio-v2-box-checked')
      || e.getAttribute('aria-checked') === 'true' || /(?:^|\s)(?:is-)?(?:checked|active|selected)(?:\s|$)/.test(e.className || ''));
    const radioNodes = [...document.querySelectorAll('label,.check-radio,.copyright-item,[role=radio]')].filter(visible);
    const repostNode = radioNodes.find(e => clean(e.innerText) === '转载');
    const originalNode = radioNodes.find(e => /^(自制|原创)$/.test(clean(e.innerText)));
    const nativeOriginal = [...document.querySelectorAll('.creation-statement-container .auth-content')]
      .some(e => /内容为自制/.test(e.textContent || '') && (e.querySelector('.bcc-checkbox-checked,input:checked,[aria-checked=true]') || /(?:^|\s)(?:selected|active)(?:\s|$)/.test(e.className)));
    const copyright = statementInput ? (nativeOriginal ? 'original' : statement === '内容为转载' ? 'repost' : '')
      : checked(repostNode) ? 'repost' : checked(originalNode) ? 'original' : '';
    const categoryNode = one('.video-human-type .select-item-cont')
      || (!statementInput && one('.partition-select,.type-item-cont,.select-item.selected'));
    const categoryText = clean(categoryNode?.innerText);
    const category = /请选择|选择分区/.test(categoryText) ? '' : categoryText;
    const declaration = [...document.querySelectorAll('label,[role=checkbox],.check-radio')].filter(visible)
      .filter(e => /AI生成|AI创作|人工智能生成/.test(e.innerText || '')).find(checked);
    // Use the same saved cover as the native save observer. Other visible
    // images under .cover-main can be toolbar icons or alternate previews.
    const mainCover = [...document.querySelectorAll('.cover-main .cover-img')]
      .find(e => visible(e) && e.style.backgroundImage);
    const cover = !mainCover && [...document.querySelectorAll('.cover-image img,.cover-preview img,.cover-main img')]
      .find(e => !e.closest('.cover-empty,.cover-empty-pill') && !e.classList.contains('add-icon') && visible(e));
    const coverNode = mainCover || cover || [...document.querySelectorAll('.cover-slot .cover-img,.cover-slot .cover-image,.cover-slot .cover-image-inner,.cover-image,.cover-preview')]
      .find(e => visible(e) && e.style.backgroundImage);
    const coverSignature = cover?.src || coverNode?.style.backgroundImage || '';
    let coverReady=!!cover&&cover.complete&&cover.naturalWidth>=32&&cover.naturalHeight>=32;
    if(!cover&&coverNode&&coverSignature&&typeof Image==='function') {
      const source=coverSignature.match(/^url\(["']?(.*?)["']?\)$/)?.[1];
      if(source&&/^https:\/\/(?:archive\.biliimg\.com|i[0-9]\.hdslb\.com)\//.test(source)) {
        const old=window.__xpicksBilibiliCover;
        if(old?.source!==source) {
          const entry={source,loaded:false};window.__xpicksBilibiliCover=entry;
          const image=new Image();image.onload=()=>{entry.loaded=image.naturalWidth>=32&&image.naturalHeight>=32;};
          image.onerror=()=>{entry.loaded=false;};image.src=source;
        }
        coverReady=window.__xpicksBilibiliCover?.source===source&&window.__xpicksBilibiliCover.loaded;
      }
    }
    const dialogs = [...document.querySelectorAll('[role=dialog],.bcc-dialog,.cover-editor')].filter(visible);
    const coverOpen = dialogs.some(e => /封面/.test(e.innerText));
    const controlName=e=>e.name||e.getAttribute('aria-label')||clean(e.closest('label')?.innerText||e.parentElement?.innerText).slice(0,80);
    const settings = [...document.querySelectorAll('input[type=checkbox],input[type=radio],[role=switch],select,input[type=datetime-local],input[placeholder*="发布时间"]')]
      .filter(e => (visible(e) || visible(e.parentElement)) && !e.closest('.cover-editor,[role=dialog],.bcc-dialog,.creation-statement-container'))
      .filter(e => !/^(自制|原创|转载)$/.test(clean(e.closest('label')?.innerText||e.parentElement?.innerText))
        && !/AI生成|AI创作|人工智能生成/.test(clean(e.closest('label')?.innerText||e.parentElement?.innerText)))
      .map(e => [controlName(e),e.matches('select,input[type=datetime-local],input[placeholder*="发布时间"]')?e.value:e.checked??e.getAttribute('aria-checked')]);
    // These are persistent native form controls, including the collapsed advanced-settings panel.
    const schedule = [...document.querySelectorAll('.time-container .switch-container')].filter(visible)
      .map(e => /(?:^|[-_\s])(?:checked|active|on)(?:$|[-_\s])/.test(e.className) || e.getAttribute('aria-checked') === 'true');
    const visibility = [...document.querySelectorAll('.vu-only-self .check-radio-v2-container')]
      .filter(checked).map(e => clean(e.querySelector('.check-radio-v2-name')?.textContent));
    const nativeControls = [...document.querySelectorAll('.video-setting .bcc-checkbox,.video-setting .switch-container')]
      .filter(e => !e.closest('.bcc-dialog,[role=dialog]')).map(e => [clean(e.closest('.setting-card')?.querySelector('.video-setting-title')?.textContent),
        clean(e.querySelector('.bcc-checkbox-label')?.textContent),!!e.querySelector('input:checked') || e.classList.contains('bcc-checkbox-checked') || e.classList.contains('switch-container-checked')]);
    const settingsSafe = !schedule.some(Boolean) && (!statementInput || visibility.length === 1 && visibility[0] === '公开可见') && !nativeOriginal;
    const safeInitialSettings = statementInput ? settingsSafe : settings.every(([,value])=>value===false||value==='false'||value===''||value===null);
    const cropOpen = dialogs.some(e => /裁剪封面|裁剪图片/.test(e.innerText));
    const userCoverSelected = [...document.querySelectorAll('input[type=file]')].some(e=>/image|\.png|\.jpg/.test(e.accept)&&e.files?.length);
    const submit = [...document.querySelectorAll('button,.submit-btn,.submit-add')].filter(visible)
      .filter(e => !e.closest('.cover-editor,[role=dialog],.bcc-dialog') && /^(立即投稿|投稿|发布)$/.test(clean(e.innerText)));
    const submitNodes = submit.filter(e => !submit.some(child=>child!==e&&e.contains(child)));
    const submitNode = submitNodes.length === 1 ? submitNodes[0] : null;
    document.querySelectorAll('[data-xpicks-bilibili-publish]').forEach(e=>e.removeAttribute('data-xpicks-bilibili-publish'));
    if (submitNode) submitNode.setAttribute('data-xpicks-bilibili-publish','true');
    const successNodes = [...document.querySelectorAll('[role=status],[role=alert],.success-title,.success-msg')].filter(visible)
      .filter(e => !e.closest('[contenteditable],textarea') && /^(投稿成功|稿件提交成功|发布成功)[！!。.\s]*$/.test(clean(e.innerText)));
    // The current uploader replaces the form in-place, without a title or a BV link.
    // Require its dedicated completion step, never text in the post or elsewhere on the page.
    const nativeStep = isCreator && location.pathname==='/platform/upload/video/frame'
      && !login && !challenge && !errors.length && !title && !editor && !submitNode
      && one('.video-complete .content-wrapper .step-des');
    const frameComplete = !!nativeStep && !nativeStep.closest('[contenteditable],textarea')
      && /^稿件投递成功[！!。.\s]*$/.test(clean(nativeStep.innerText));
    if(frameComplete)successNodes.push(nativeStep);
    const success = successNodes.length > 0 || (!title && /\/upload\/(?:video\/)?success/.test(location.pathname) && /投稿成功|稿件提交成功/.test(body));
    const receiptScope=frameComplete?nativeStep.closest('.content-wrapper'):
      successNodes[0]?.closest('.success-panel,.success-page,.publish-success,[role=dialog]');
    const receiptTitle=clean(receiptScope?.querySelector('.video-title,.title-text')?.textContent);
    const receiptSignature=success?JSON.stringify([location.href,successNodes.map(e=>clean(e.innerText)),receiptTitle]):'';
    const resultLink = success ? [...(receiptScope||document).querySelectorAll('a[href]')].find(e => /^https:\/\/www\.bilibili\.com\/video\/(?:BV|av)[A-Za-z0-9]+/.test(e.href))?.href || '' : '';
    const readQuill=node=>{
      if(node.nodeType===3)return node.textContent||'';
      if(node.nodeName==='BR')return '\n';
      if(node.childNodes.length===1&&node.firstChild.nodeName==='BR')return '';
      return [...node.childNodes].map(readQuill).join('');
    };
    const richText = nativeEditor ? [...nativeEditor.childNodes].map(readQuill).join('\n') : editor?.value ?? editor?.innerText;
    return {url:location.href,isCreator,login,challenge,success,frameComplete,resultLink,receiptTitle,receiptSignature,token:document.documentElement.getAttribute('data-xpicks-bilibili-token') || '',
      title:clean(title?.value),text:clean(richText),source:clean(source?.value),tags,tagInput:clean(tagInput?.value),copyright,category,
      hasTitle:!!title,hasEditor:!!editor,hasSource:!!source,hasTags:!!tagInput,hasCategory:!!categoryNode,
      hasStatement:!!statementInput,statement,statementOptions,editRevision:Number(document.documentElement.getAttribute('data-xpicks-bilibili-edit-revision')||0),
      aiDeclared:statement==='含AI生成内容'||!!declaration,mediaPresent:videoItems.length>0 || !!video,mediaReady:uploadComplete&&!uploadBusy&&!uploadFailed,
      fileNames,uploadBusy,uploadFailed,mediaSignature:JSON.stringify([fileNames,video?.currentSrc || video?.src || '',videoItems.length]),
      coverSignature,coverReady,coverOpen,cropOpen,userCoverSelected,
      settingsEmpty:settings.length===0&&!statementInput,safeInitialSettings,settingsSafe,
      settingsSignature:JSON.stringify([settings,schedule,visibility,nativeControls]),submitEnabled:!!submitNode && !submitNode.disabled
        &&submitNode.getAttribute('aria-disabled')!=='true'&&!/(?:^|[-_\s])(?:disabled|loading)(?:$|[-_\s])/.test(submitNode.className)
        &&getComputedStyle(submitNode).pointerEvents!=='none',errors};
  });
}

const protectedFields=['title','text','source','tags','tagInput','copyright','category','aiDeclared','statement','mediaSignature','coverSignature','settingsSignature'];
const captured=state=>Object.fromEntries(protectedFields.map(k=>[k,state[k]]));
async function checkpoint(ctx,state) {
  if(state)ctx.draft.bilibili.last=captured(state);
  if(await ctx.saveDraft()===false)throw new Error('B 站草稿状态未能保存，已停止操作。');
}
function unchanged(state,draft,allow=[]) {
  const last=draft.bilibili?.last;
  return !!last&&state.token===draft.token&&protectedFields.filter(k=>!allow.includes(k))
    .every(k=>JSON.stringify(state[k])===JSON.stringify(last[k]));
}
const pause=state=>state.login?answer('login','请先登录 B 站创作中心。'):
  state.challenge?answer('user_editing','B 站需要安全验证，请在任务 Space 中完成。'):null;
async function clickText(page,text) {
  const marked=await page.evaluate(text=>{
    const visible=e=>e.getBoundingClientRect().width>0&&e.getBoundingClientRect().height>0&&getComputedStyle(e).display!=='none'&&getComputedStyle(e).visibility!=='hidden';
    // Prefer the actual native option row rather than a nested text span.
    const native=[...document.querySelectorAll('.creation-statement-container .bcc-option')]
      .filter(e=>visible(e)&&e.textContent.trim()===text);
    if(native.length) {
      if(native.length!==1)return false;
      document.querySelectorAll('[data-xpicks-bilibili-choice]').forEach(e=>e.removeAttribute('data-xpicks-bilibili-choice'));
      native[0].setAttribute('data-xpicks-bilibili-choice','true');return true;
    }
    const nodes=[...document.querySelectorAll('label,button,[role=radio],.check-radio,.select-item,.copyright-item,span,div')]
      .filter(e=>visible(e)&&!e.closest('[contenteditable],textarea,input')&&e.textContent.trim()===text&&!e.querySelector('input[type=text],textarea'));
    const leaves=nodes.filter(e=>!nodes.some(child=>child!==e&&e.contains(child)));
    if(leaves.length!==1)return false;
    const chosen=leaves[0].closest('label,[role=radio],button,.check-radio,.select-item,.copyright-item')||leaves[0];
    document.querySelectorAll('[data-xpicks-bilibili-choice]').forEach(e=>e.removeAttribute('data-xpicks-bilibili-choice'));
    chosen.setAttribute('data-xpicks-bilibili-choice','true');return true;
  },text);
  if(!marked)return false;
  await page.click('[data-xpicks-bilibili-choice="true"]');return true;
}
const equal=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
// Selecting the native repost statement removes exactly the original-only
// watermark setting. No other settings change is authorized by this transition.
function nativeRepostSettingsChanged(state,pending) {
  if(pending.key!=='statement'||pending.expected?.statement!=='内容为转载'||state.statement!=='内容为转载'
    ||state.copyright!=='repost'||!state.hasSource||!state.settingsSafe)return false;
  try {
    const old=JSON.parse(pending.before.settingsSignature),current=JSON.parse(state.settingsSignature);
    if(!Array.isArray(old)||old.length!==4||!Array.isArray(old[3])||!Array.isArray(current)||current.length!==4)return false;
    const matches=old[3].filter(row=>equal(row,['添加水印','开启',true]));
    if(matches.length!==1)return false;
    const expected=[...old.slice(0,3),old[3].filter(row=>!equal(row,['添加水印','开启',true]))];
    return equal(current,expected);
  } catch {return false;}
}
function pendingMatches(state,draft,pending) {
  if(!pending||pending.request_hash!==draft.bilibili?.request_hash||state.token!==draft.token||pending.token!==draft.token)return false;
  return protectedFields.filter(key=>!pending.allow.includes(key)).every(key=>equal(state[key],pending.before[key])
    ||key==='settingsSignature'&&nativeRepostSettingsChanged(state,pending));
}
function expectedPending(state,pending) {
  return Object.entries(pending.expected).every(([key,value])=>equal(state[key],value));
}
function pendingProgress(state,pending) {
  return Object.entries(pending.expected).every(([key,value])=>equal(state[key],value)
    ||equal(state[key],pending.before[key]??pending.before_checks?.[key])
    ||(pending.intermediate?.[key]||[]).some(option=>equal(state[key],option)));
}
async function reconcilePending(ctx) {
  const pending=ctx.draft.bilibili?.pending_operation;if(!pending)return true;
  const deadline=Date.now()+3500;
  do {
    const state=await inspectBilibili(ctx.page);
    if(pause(state)||!pendingMatches(state,ctx.draft,pending))return false;
    if(expectedPending(state,pending)) {
      Object.assign(ctx.draft.bilibili,pending.complete||{});
      delete ctx.draft.bilibili.pending_operation;
      await checkpoint(ctx,state);return true;
    }
    if(!pendingProgress(state,pending)||Date.now()>=deadline)return false;
    await sleep(90);
  }while(true);
}
async function mutate(ctx,action,allow,expected,step) {
  const before=await inspectBilibili(ctx.page);
  if(pause(before)||!unchanged(before,ctx.draft))return false;
  if(step) {
    if(ctx.draft.bilibili.pending_operation)return false;
    ctx.draft.bilibili.pending_operation={key:step.key,token:ctx.draft.token,request_hash:ctx.draft.bilibili.request_hash,
      before:captured(before),before_checks:Object.fromEntries(Object.keys(step.expected).map(key=>[key,before[key]])),
      allow,expected:step.expected,intermediate:step.intermediate,complete:step.complete,edit_revision:before.editRevision};
    await checkpoint(ctx);
  }
  try {
    if(await action()===false)return false;
  } catch(error) {
    // A native paste may already be in the editor even when clipboard restoration
    // fails. Never paste again; inspect the pending expected result read-only.
    if(workspaceInterrupted(error)||human(error)||!step)throw error;
    ctx.draft.bilibili.pending_operation.last_error=String(error?.message||error).slice(0,500);
    await checkpoint(ctx);
    if(!await reconcilePending(ctx))throw error;
    return true;
  }
  if(step)return reconcilePending(ctx);
  const after=await inspectBilibili(ctx.page);
  if(pause(after)||!unchanged(after,ctx.draft,allow)||!expected(after))return false;
  await checkpoint(ctx,after);return true;
}
async function acknowledgeLegacyPaste(ctx,input,state) {
  const record=ctx.draft.bilibili;
  // Older releases stored no operation marker before paste. Only acknowledge the
  // exact already-approved body in the same owned editor; never write to it.
  if(record.pending_operation||record.body_done||!record.title_done||record.last?.text!==''
    ||record.request_hash!==input.request_hash||state.text!==input.text||!state.hasEditor
    ||!unchanged(state,ctx.draft,['text']))return false;
  record.body_done=true;await checkpoint(ctx,state);return true;
}
// The native classifier may replace its provisional partition after upload,
// even while the creation-statement dropdown is opening. Accept this one
// derived field only on an unchanged, owned, pre-copy upload. A real user
// category selection requires additional trusted events and stays protected.
function initialNativeCategory(state,input,draft,pending=null) {
  const record=draft.bilibili,baseline=pending?.before||record.last;
  const stem=path.basename(input.media_file,path.extname(input.media_file));
  const revision=pending?(pending.edit_revision??record.upload_revision)+1:record.upload_revision;
  if(!baseline||!state.hasStatement||!state.mediaReady||!record.media_recorded
    ||record.request_hash!==input.request_hash||state.token!==draft.token
    ||record.title_done||record.body_done||record.source_done||record.cover_done||record.cover_in_progress
    ||draft.submission_started||draft.published||!state.settingsSafe||!matchingFile(state,input)
    ||!state.fileNames.length||state.title!==stem||baseline.title!==stem||state.text||baseline.text
    ||state.source||state.tagInput||!nativeUnmarked(state.statement)||state.copyright==='original'
    ||state.aiDeclared||state.editRevision!==revision
    ||!['游戏','动画','科技数码','人工智能','生活','vlog','影视','音乐','知识','娱乐','资讯','运动','美食','时尚','汽车','动物圈','鬼畜'].includes(state.category)
    ||!protectedFields.filter(k=>k!=='category').every(k=>equal(state[k],baseline[k])))return false;
  if(pending) {
    const expected=input.ai_generated?'含AI生成内容':'内容为转载';
    if(pending.key!=='statement'||pending.token!==draft.token||pending.request_hash!==input.request_hash
      ||pending.expected?.statement!==expected||!state.statementOptions?.includes(expected))return false;
  }
  return true;
}
async function acknowledgeInitialCategory(ctx,input,state,pending=null) {
  if(!initialNativeCategory(state,input,ctx.draft,pending))return false;
  if(pending)pending.before.category=state.category;
  await checkpoint(ctx,state);
  return true;
}
async function chooseNativeStatement(ctx,input,expected) {
  let state=await inspectBilibili(ctx.page);
  if(!state.statementOptions?.includes(expected)) {
    await ctx.page.click(BILIBILI_SELECTORS.statement);
    await ctx.page.waitForFunction(label=>[...document.querySelectorAll('.creation-statement-container .bcc-option')]
      .some(e=>e.getBoundingClientRect().width>0&&e.textContent.trim()===label),expected,{timeout:10000});
    state=await inspectBilibili(ctx.page);
  }
  const pending=ctx.draft.bilibili.pending_operation;
  if(!pendingMatches(state,ctx.draft,pending)) {
    if(!await acknowledgeInitialCategory(ctx,input,state,pending))return false;
  }
  if(expectedPending(state,pending))return true;
  if(!nativeUnmarked(state.statement))return false;
  return clickText(ctx.page,expected);
}
async function resumeNativeStatement(ctx,input,state) {
  const pending=ctx.draft.bilibili.pending_operation;
  if(pending?.key!=='statement'||!state.statementOptions?.includes(pending.expected?.statement)
    ||!initialNativeCategory(state,input,ctx.draft,pending))return false;
  // The dropdown remains open and the expected selection has not happened.
  // This is a metadata choice, never the final publish button.
  if(!await acknowledgeInitialCategory(ctx,input,state,pending))return false;
  return await chooseNativeStatement(ctx,input,pending.expected.statement)&&await reconcilePending(ctx);
}
async function waitMedia(page) {
  await page.waitForFunction(()=>{
    const body=document.body.innerText||'';
    return /上传完成|上传成功|上传失败/.test(body)||/安全验证|扫码登录/.test(body);
  },undefined,{timeout:50000}).catch(ordinaryTimeout);
  return inspectBilibili(page);
}
function matchingFile(state,input) {
  const base=path.basename(input.media_file),stem=path.basename(input.media_file,path.extname(input.media_file));
  return !state.userCoverSelected&&(!state.fileNames.length||state.fileNames.length===1&&[base,stem].includes(state.fileNames[0]));
}
const nativeUnmarked=statement=>statement===''||statement==='内容无需标注';
function firstUploadState(state,input,draft) {
  const last=draft.bilibili.last,autoTitle=path.basename(input.media_file,path.extname(input.media_file));
  const ownedNativeDefaults=state.hasStatement&&Number.isInteger(draft.bilibili.upload_revision)
    &&state.editRevision===draft.bilibili.upload_revision;
  if(ownedNativeDefaults)return state.token===draft.token&&matchingFile(state,input)
    &&(state.title===last.title||state.title===autoTitle)
    &&['text','source','tagInput'].every(k=>JSON.stringify(state[k])===JSON.stringify(last[k]))
    &&nativeUnmarked(state.statement)&&!state.aiDeclared&&state.copyright!=='original'&&state.settingsSafe;
  return state.token===draft.token&&matchingFile(state,input)
    &&(state.title===last.title||state.title===autoTitle)
    &&['text','source','tags','tagInput','category','aiDeclared'].every(k=>JSON.stringify(state[k])===JSON.stringify(last[k]))
    &&(state.copyright===last.copyright||!last.copyright&&state.copyright==='original')
    &&(state.settingsSignature===last.settingsSignature||draft.bilibili.settings_were_empty&&state.safeInitialSettings);
}
async function settleInitialMetadata(ctx,input,state) {
  if(firstUploadState(state,input,ctx.draft))return state;
  const last=ctx.draft.bilibili.last,autoTitle=path.basename(input.media_file,path.extname(input.media_file));
  const canWait=state.hasStatement&&state.token===ctx.draft.token&&matchingFile(state,input)
    &&state.editRevision===ctx.draft.bilibili.upload_revision
    &&(state.title===last.title||state.title===autoTitle)
    &&['text','source','tagInput'].every(k=>equal(state[k],last[k]))
    &&nativeUnmarked(state.statement)&&!state.aiDeclared&&state.copyright!=='original'&&!pause(state);
  if(!canWait)return state;
  await ctx.page.waitForFunction(()=>{
    const visible=e=>e&&e.getBoundingClientRect().width>0&&e.getBoundingClientRect().height>0;
    return [...document.querySelectorAll('.vu-only-self .check-radio-v2-container')]
      .some(e=>visible(e)&&e.querySelector('.check-radio-v2-box-checked,input:checked')
        &&e.querySelector('.check-radio-v2-name')?.textContent.trim()==='公开可见');
  },undefined,{timeout:10000}).catch(ordinaryTimeout);
  return inspectBilibili(ctx.page);
}
const categoryReady=state=>state.hasCategory&&!!state.category&&!/请选择|选择分区/.test(state.category);
const attributionReady=(state,input)=>state.hasStatement
  ?state.statement===(input.ai_generated?'含AI生成内容':'内容为转载')&&state.copyright!=='original'
    &&(!input.source_in_caption||state.hasSource||state.text.includes(input.source))
    &&(!state.hasSource||state.source===input.source)
  :state.copyright==='repost'&&state.source===input.source;
const draftReady=(state,input)=>state.mediaReady&&!state.uploadBusy&&state.submitEnabled&&!state.coverOpen&&!state.cropOpen
  &&state.coverReady&&!state.errors.length&&categoryReady(state)&&attributionReady(state,input)
  &&(!state.hasStatement||state.settingsSafe)&&state.title===input.title&&state.text===input.text
  &&JSON.stringify(state.tags)===JSON.stringify(input.tags)&&!state.tagInput&&(!input.ai_generated||state.aiDeclared);
async function canvasSignatures(page) {
  return page.evaluate(async()=>{
    const canvases=[...document.querySelectorAll('.cover-editor-content-right canvas.lower-canvas[data-fabric=main]')]
      .filter(e=>e.getBoundingClientRect().width>0);
    return Promise.all(canvases.map(async canvas=>{
      const digest=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(canvas.toDataURL('image/png')));
      return [...new Uint8Array(digest)].map(n=>n.toString(16).padStart(2,'0')).join('');
    }));
  });
}
async function armCoverReceipt(ctx,operation) {
  return ctx.page.evaluate(({token,key,before,previews})=>{
    if(document.documentElement.getAttribute('data-xpicks-bilibili-token')!==token)return false;
    window.__xpicksBilibiliCoverSave?.observer?.disconnect();
    const record={token,key,before,previews,saved_signature:''};
    const visible=e=>e.getBoundingClientRect().width>0&&e.getBoundingClientRect().height>0;
    const observer=new MutationObserver(()=>{
      if(record.saved_signature||document.documentElement.getAttribute('data-xpicks-bilibili-token')!==token
        ||[...document.querySelectorAll('.cover-editor')].some(visible))return;
      const image=[...document.querySelectorAll('.cover-main .cover-img')].find(e=>visible(e)&&e.style.backgroundImage);
      const signature=image?.style.backgroundImage||'';
      if(signature&&signature!==before){record.saved_signature=signature;record.observed_at=Date.now();}
    });
    observer.observe(document.body,{subtree:true,childList:true,attributes:true,attributeFilter:['style','class']});
    record.observer=observer;window.__xpicksBilibiliCoverSave=record;return true;
  },{token:ctx.draft.token,key:operation.receipt_key,before:operation.before,previews:operation.verified_preview});
}
// The partition is a tag-based suggestion, not an explicit part of the request.
// Bilibili may reclassify an upload while saving its cover. Keep the current
// native selection only at this checkpoint, after verifying the bound receipt.
function coverSnapshotMatches(state,draft,input) {
  if(state.coverOpen||state.cropOpen||pause(state))return false;
  if(unchanged(state,draft,['coverSignature']))return true;
  return state.hasStatement&&state.settingsSafe&&categoryReady(state)&&!state.errors.length
    &&draft.bilibili.last?.category===input.nativeCategory
    &&unchanged(state,draft,['coverSignature','category']);
}
async function reconcileNativeCover(ctx,input,state) {
  const operation=ctx.draft.bilibili?.cover_operation;
  if(!operation||operation.stage!=='saving'||operation.request_hash!==input.request_hash
    ||operation.layout_hash!==input.cover_layout?.sha256||operation.token!==ctx.draft.token
    ||!coverSnapshotMatches(state,ctx.draft,input))return false;
  const receipt=await ctx.page.evaluate(()=>{
    const item=window.__xpicksBilibiliCoverSave;
    return item?{token:item.token,key:item.key,previews:item.previews,saved_signature:item.saved_signature,observed_at:item.observed_at}:null;
  });
  if(receipt?.token!==ctx.draft.token||receipt.key!==operation.receipt_key||!receipt.observed_at
    ||!equal(receipt.previews,operation.verified_preview)||!receipt.saved_signature
    ||receipt.saved_signature!==state.coverSignature||receipt.saved_signature===operation.before)return false;
  if(!state.coverReady) {
    // On crash recovery this inspection may have just started loading the saved
    // background image. Await that same verified URL instead of requiring a second retry.
    try {await ctx.page.waitForFunction(()=>window.__xpicksBilibiliCover?.loaded===true,undefined,{timeout:5000});}
    catch(error){if(workspaceInterrupted(error)||human(error))throw error;return false;}
    state=await inspectBilibili(ctx.page);
    if(!state.coverReady||!coverSnapshotMatches(state,ctx.draft,input)
      ||state.coverSignature!==receipt.saved_signature)return false;
  }
  ctx.draft.bilibili.cover_done=true;
  ctx.draft.bilibili.cover_receipt={...receipt,layout_hash:operation.layout_hash,category:state.category};
  delete ctx.draft.bilibili.cover_operation;delete ctx.draft.bilibili.cover_in_progress;
  await checkpoint(ctx,state);return true;
}
async function applyNativeCover(input,ctx,state) {
  const {page,draft}=ctx,record=draft.bilibili;
  if(!input.cover_file_horizontal||!input.cover_layout)return answer('error','B 站需要重新准备可完整展示的双比例封面。');
  let operation=record.cover_operation;
  if(operation&&(operation.request_hash!==input.request_hash||operation.layout_hash!==input.cover_layout.sha256
    ||operation.token!==draft.token))return editing();
  if(operation?.stage==='saving')return await reconcileNativeCover(ctx,input,state)?null:
    answer('user_editing','B 站封面保存结果尚待核对，已保留，未重复确认。');
  if(!operation) {
    if(record.cover_in_progress)return answer('user_editing','B 站封面仍待核对，已保留当前编辑结果。');
    operation={stage:'opening',token:draft.token,request_hash:input.request_hash,layout_hash:input.cover_layout.sha256,before:state.coverSignature};
    record.cover_operation=operation;record.cover_in_progress=true;await checkpoint(ctx);
  }
  if(!unchanged(state,draft))return editing();
  if(operation.stage==='opening') {
    if(state.userCoverSelected)return editing();
    // Opening is reversible. Retry it only while every protected field is still
    // the original snapshot and no native editor/file selection has appeared.
    if(!state.coverOpen&&!await clickText(page,'封面设置')&&!await clickText(page,'添加封面'))return answer('user_editing','B 站封面入口尚未就绪。');
    await page.waitForFunction(()=>[...document.querySelectorAll('.cover-editor')]
      .some(e=>e.getBoundingClientRect().width>0),undefined,{timeout:15000});
    state=await inspectBilibili(page);if(!unchanged(state,draft)||state.userCoverSelected)return editing();
    operation.stage='open';await checkpoint(ctx);
  }
  if(operation.stage==='open') {
    state=await inspectBilibili(page);
    if(!state.coverOpen||state.userCoverSelected||!unchanged(state,draft))return editing();
    operation.before_pixels=await canvasSignatures(page);
    if(operation.before_pixels.length!==2) {
      // The actual cover dialog appears before both Fabric canvases have
      // mounted. Observe the two native panels before recording their baseline.
      await page.waitForFunction(()=>{
        const canvases=[...document.querySelectorAll('.cover-editor-content-right canvas.lower-canvas[data-fabric=main]')]
          .filter(e=>{const r=e.getBoundingClientRect();return r.width>0&&r.height>0&&e.width>0&&e.height>0;});
        return canvases.length===2;
      },undefined,{timeout:15000}).catch(ordinaryTimeout);
      state=await inspectBilibili(page);
      if(!state.coverOpen||state.userCoverSelected||!unchanged(state,draft))return editing();
      operation.before_pixels=await canvasSignatures(page);
    }
    if(operation.before_pixels.length!==2)return answer('user_editing','B 站双比例封面预览尚未就绪，已保留草稿。');
    operation.stage='uploading';await checkpoint(ctx);
    await page.setInputFiles(BILIBILI_SELECTORS.coverFile,[input.cover_file_horizontal]);
  }
  if(operation.stage==='uploading') {
    // Resume by reading the already selected File and canvases; never upload twice.
    const beforePixels=operation.before_pixels;
  const verified=await page.waitForFunction(async ({name,size,sha256,beforePixels})=>{
    const file=document.querySelector('.cover-editor .cover-upload input[type=file][accept*="image"]')?.files?.[0];
    if(!file||file.name!==name||file.size!==size)return false;
    const digest=await crypto.subtle.digest('SHA-256',await file.arrayBuffer());
    if([...new Uint8Array(digest)].map(n=>n.toString(16).padStart(2,'0')).join('')!==sha256)return false;
    const canvases=[...document.querySelectorAll('.cover-editor-content-right canvas.lower-canvas[data-fabric=main]')]
      .filter(e=>e.getBoundingClientRect().width>0);
    const signatures=await Promise.all(canvases.map(async canvas=>{
      const digest=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(canvas.toDataURL('image/png')));
      return [...new Uint8Array(digest)].map(n=>n.toString(16).padStart(2,'0')).join('');
    }));
    if(canvases.length!==2||canvases.some((e,i)=>!e.width||!e.height||signatures[i]===beforePixels[i]))return false;
    const source=await createImageBitmap(file);
    try {
      const samples=(canvas)=>{
        const small=document.createElement('canvas');small.width=48;small.height=32;
        const context=small.getContext('2d',{willReadFrequently:true});
        context.drawImage(canvas,0,0,48,32);return context.getImageData(0,0,48,32).data;
      };
      return canvases.every(canvas=>{
        const actual=samples(canvas);
        return [Math.min,Math.max].some(scaleFor=>{
          const expected=document.createElement('canvas');expected.width=canvas.width;expected.height=canvas.height;
          const context=expected.getContext('2d');context.fillStyle='#000';context.fillRect(0,0,expected.width,expected.height);
          const scale=scaleFor(expected.width/source.width,expected.height/source.height);
          context.drawImage(source,(expected.width-source.width*scale)/2,(expected.height-source.height*scale)/2,source.width*scale,source.height*scale);
          const wanted=samples(expected);let difference=0;
          for(let i=0;i<actual.length;i+=4)difference+=Math.abs(actual[i]-wanted[i])+Math.abs(actual[i+1]-wanted[i+1])+Math.abs(actual[i+2]-wanted[i+2]);
          return difference/(48*32*3)<=8;
        });
      });
    } finally {source.close();}
  },{name:path.basename(input.cover_file_horizontal),size:fs.statSync(input.cover_file_horizontal).size,sha256:input.cover_layout.sha256,beforePixels},{timeout:30000}).then(()=>true,()=>false);
    if(!verified)return answer('user_editing','B 站封面预览尚未核实完整画面，已保留，暂未提交。');
    state=await inspectBilibili(page);if(!unchanged(state,draft))return editing();
    operation.verified_preview=await canvasSignatures(page);
    if(operation.verified_preview.length!==2)return editing();
    operation.stage='verified';await checkpoint(ctx);
  }
  if(operation.stage!=='verified'||!equal(await canvasSignatures(page),operation.verified_preview))return editing();
  state=await inspectBilibili(page);if(!unchanged(state,draft))return editing();
  operation.receipt_key=crypto.randomBytes(16).toString('hex');
  if(!await armCoverReceipt(ctx,operation))return editing();
  operation.stage='saving';await checkpoint(ctx);
  // Saving has a durable one-click boundary. A later retry may only claim its
  // bound native save receipt, never press the confirmation button again.
  if(!unchanged(await inspectBilibili(page),draft)||!equal(await canvasSignatures(page),operation.verified_preview))return editing();
  await page.click('.cover-editor .button.submit');
  await page.waitForFunction(key=>window.__xpicksBilibiliCoverSave?.key===key
    &&!!window.__xpicksBilibiliCoverSave.saved_signature,operation.receipt_key,{timeout:20000});
  state=await inspectBilibili(page);
  await page.waitForFunction(()=>window.__xpicksBilibiliCover?.loaded===true,undefined,{timeout:15000});
  state=await inspectBilibili(page);
  return await reconcileNativeCover(ctx,input,state)?null:answer('user_editing','B 站封面保存结果尚待核对，已保留，未重复确认。');
}

async function applyCover(input,ctx) {
  if(!input.cover_file||ctx.draft.bilibili.cover_done)return null;
  const {page,draft}=ctx;
  let state=await inspectBilibili(page);
  if(!unchanged(state,draft))return editing();
  if(state.hasStatement)return applyNativeCover(input,ctx,state);
  if(draft.bilibili.cover_in_progress)return answer('user_editing','B 站封面尚待核对，请在原页面确认。');
  const before=state.coverSignature;
  draft.bilibili.cover_in_progress=true;await checkpoint(ctx);
  if(!await clickText(page,'更换封面')&&!await clickText(page,'设置封面')&&!await clickText(page,'编辑封面'))return answer('user_editing','B 站封面入口暂未就绪，请在平台查看。');
  state=await inspectBilibili(page);if(!unchanged(state,draft))return editing();
  const marked=await page.evaluate(()=>{
    const visible=e=>!!e&&e.getBoundingClientRect().width>0&&getComputedStyle(e).visibility!=='hidden';
    const nodes=[...document.querySelectorAll('input[type=file]')].filter(e=>/image|\.png|\.jpg/.test(e.accept)&&visible(e.parentElement));
    if(nodes.length!==1||nodes[0].files?.length)return false;
    nodes[0].setAttribute('data-xpicks-bilibili-cover-file','true');return true;
  });
  if(!marked)return answer('user_editing','B 站封面上传入口需要核对，请在平台查看。');
  await page.setInputFiles('[data-xpicks-bilibili-cover-file=true]',[input.cover_file]);
  await page.waitForFunction(()=>[...document.querySelectorAll('button')].some(e=>/^(完成|确定|确认)$/.test(e.textContent.trim())&&!e.disabled),undefined,{timeout:15000}).catch(ordinaryTimeout);
  state=await inspectBilibili(page);
  if(!unchanged(state,draft,['coverSignature']))return editing();
  if(state.cropOpen)return answer('user_editing','请先在 B 站核对封面裁剪，确保主体与原作者署名完整。');
  if(!await clickText(page,'完成')&&!await clickText(page,'确定')&&!await clickText(page,'确认'))return answer('user_editing','B 站封面仍在处理，请在平台查看。');
  state=await inspectBilibili(page);
  if(!unchanged(state,draft,['coverSignature'])||state.coverOpen||!state.coverReady||!state.coverSignature||state.coverSignature===before)return answer('user_editing','B 站封面尚未核实保存，请在平台查看。');
  draft.bilibili.cover_done=true;delete draft.bilibili.cover_in_progress;await checkpoint(ctx,state);return null;
}
async function confirmSubmission(ctx) {
  try {
    const state=await inspectBilibili(ctx.page),job=ctx.draft.bilibili;
    const fresh=state.success&&state.receiptSignature&&state.receiptSignature!==job?.before_receipt;
    const sameDraft=!!ctx.draft.token&&state.token===ctx.draft.token&&state.url===job?.submission_url&&!state.hasEditor;
    const matched=state.receiptTitle?state.receiptTitle===job?.expected_title&&(!state.frameComplete||sameDraft):sameDraft;
    if(state.isCreator&&fresh&&matched&&job?.submission_url) {
      ctx.draft.published=true;ctx.draft.ready=false;ctx.draft.url=state.resultLink||BILIBILI_REVIEW_URL;await ctx.saveDraft();
      return answer('published','已提交 B 站，审核结果可在平台查看。',ctx.draft.url);
    }
  }catch(error) {
    return {...answer('uncertain','B 站投稿结果待核对，请在创作中心检查，系统不会重复提交。'),...interruption(error)};
  }
  return answer('uncertain','B 站投稿结果待核对，请在创作中心检查，系统不会重复提交。');
}
export async function prepareBilibili(data,ctx) {
  const {page,draft}=ctx;
  if(!page||!draft||typeof ctx.saveDraft!=='function')throw new Error('B 站适配器缺少草稿上下文。');
  if(draft.published)return answer('published',null,draft.url);
  if(draft.submission_started)return confirmSubmission(ctx);
  let input;
  try {input=validateBilibiliInput(data);}catch(error){return answer('error',error.message);}
  try {
    let state=await inspectBilibili(page);
    if(state.url==='about:blank') {
      await page.goto(BILIBILI_ENTRY_URL);
      await page.waitForFunction(()=>document.querySelector('.bcc-upload-wrapper input[type=file]')||/扫码登录|密码登录/.test(document.body.innerText),undefined,{timeout:25000}).catch(ordinaryTimeout);
      state=await inspectBilibili(page);
    }
    if(pause(state))return pause(state);
    if(!state.isCreator||!/\/platform\/upload/.test(state.url))return editing();
    const addingDerivedCover=!!input.cover_layout&&draft.bilibili?.request_hash===input.legacy_request_hash
      &&draft.bilibili.request_hash!==input.request_hash&&!draft.submission_started&&!draft.published
      &&!draft.bilibili.cover_done&&!draft.bilibili.cover_in_progress&&!state.coverOpen;
    if(draft.bilibili?.request_hash&&draft.bilibili.request_hash!==input.request_hash&&!addingDerivedCover)return editing();
    if(draft.bilibili) {
      if(!draft.token||state.token!==draft.token)return editing();
      if(draft.bilibili.cover_operation?.stage==='saving') {
        if(!await reconcileNativeCover(ctx,input,state))return answer('user_editing','B 站封面保存结果尚待核对，已保留，未重复确认。');
        state=await inspectBilibili(page);
      }
      if(draft.bilibili.pending_operation) {
        if(!await reconcilePending(ctx)) {
          state=await inspectBilibili(page);
          if(!await resumeNativeStatement(ctx,input,state))return editing();
        }
        state=await inspectBilibili(page);
      } else if(await acknowledgeLegacyPaste(ctx,input,state)) {
        state=await inspectBilibili(page);
      }
      if(draft.bilibili.upload_started&&!draft.bilibili.media_recorded) {
        if(draft.bilibili.metadata_seeded&&!state.hasStatement) {
          if(!unchanged(state,draft,['mediaSignature','coverSignature'])||!matchingFile(state,input))return editing();
        } else {
          state=await settleInitialMetadata(ctx,input,state);
          if(!firstUploadState(state,input,draft))return answer('user_editing','B 站上传后的原生表单仍需核对，已保留原草稿。');
        }
      } else if(!unchanged(state,draft)&&!await acknowledgeInitialCategory(ctx,input,state))return editing();
      if(addingDerivedCover) {
        // This upgrades only the derived image; the original approved copy, file
        // metadata and source must still hash exactly like the existing request.
        if(!unchanged(state,draft))return editing();
        draft.bilibili.request_hash=input.request_hash;draft.ready=false;await checkpoint(ctx);
      }
    } else {
      if(state.title||state.text||state.mediaPresent||state.source||state.tags.length||state.tagInput||state.coverOpen||state.aiDeclared)return editing();
      draft.token||=crypto.randomBytes(16).toString('hex');
      draft.bilibili={request_hash:input.request_hash,expected_title:input.title,settings_were_empty:state.settingsEmpty};
      draft.ready=false;
      await page.evaluate(token=>{
        document.documentElement.setAttribute('data-xpicks-bilibili-token',token);
        document.documentElement.setAttribute('data-xpicks-bilibili-edit-revision','0');
        // Before metadata edits begin, only the upload input belongs to this task.
        // A real edit or control click during upload prevents adopting native defaults.
        const track=event=>{
          if(!event.isTrusted||!event.target?.closest||event.target.closest('input[type=file]'))return;
          const scope=event.target.closest('#tag-container,.video-title,.video-human-type,.creation-statement-container,.archive-info-editor,.cover,.video-setting,.time-container');
          if(!scope)return;
          const attr='data-xpicks-bilibili-edit-revision';
          document.documentElement.setAttribute(attr,String(Number(document.documentElement.getAttribute(attr)||0)+1));
        };
        for(const name of ['input','change','pointerdown'])document.addEventListener(name,track,true);
      },draft.token);
      state.token=draft.token;state.editRevision=0;draft.bilibili.upload_revision=0;await checkpoint(ctx,state);
    }
    if(draft.ready)return draftReady(state,input)?answer('ready'):answer('user_editing',state.errors[0]||'B 站草稿还需核对，请在平台查看。');
    if(!draft.bilibili.upload_started) {
      draft.bilibili.upload_started=true;await checkpoint(ctx);
      await page.setInputFiles(BILIBILI_SELECTORS.upload,[input.media_file]);
    }
    if(!draft.bilibili.metadata_seeded) {
      state=await inspectBilibili(page);
      if(!state.hasTitle||!state.hasEditor) {
        await page.waitForFunction(()=>document.querySelector('input[placeholder*="标题"]')||/安全验证|扫码登录/.test(document.body.innerText),undefined,{timeout:15000}).catch(ordinaryTimeout);
        state=await inspectBilibili(page);
      }
      if(pause(state))return pause(state);
      if(!state.hasTitle||!state.hasEditor)return answer('user_editing','B 站编辑表单尚未就绪，已保留上传进度。');
      state=await settleInitialMetadata(ctx,input,state);
      if(!firstUploadState(state,input,draft))return answer('user_editing','B 站上传后的原生表单仍需核对，已保留原草稿。');
      draft.bilibili.metadata_seeded=true;await checkpoint(ctx,state);
    }
    if(!draft.bilibili.media_recorded) {
      state=await waitMedia(page);
      if(pause(state))return pause(state);
      if(state.hasStatement)state=await settleInitialMetadata(ctx,input,state);
      if(state.hasStatement?!firstUploadState(state,input,draft):
        !unchanged(state,draft,['mediaSignature','coverSignature'])||!matchingFile(state,input))return editing();
      if(state.errors.length)return answer('user_editing',state.errors[0]);
      if(!state.mediaReady)return answer('user_editing','B 站视频仍在上传或处理，已保留进度，请稍后继续。');
      draft.bilibili.media_recorded=true;
      if(state.hasStatement)draft.bilibili.native_auto_tags=[...state.tags];
      await checkpoint(ctx,state);
    }
    state=await inspectBilibili(page);
    if(!unchanged(state,draft)&&!await acknowledgeInitialCategory(ctx,input,state))return editing();
    if(state.hasStatement) {
      if(input.source_in_caption&&!state.hasSource&&!input.text.includes(input.source))
        return answer('error','B 站分享文案需保留原视频来源地址，请在工具中补充后继续。');
      const expected=input.ai_generated?'含AI生成内容':'内容为转载';
      if(state.statement!==expected) {
        // This exact label is Bilibili's automatic initial setting, observed
        // on an owned, unedited upload. Do not treat it as an author choice.
        if(!nativeUnmarked(state.statement)||state.statement!==(draft.bilibili.last?.statement||''))return editing();
        if(!await mutate(ctx,()=>chooseNativeStatement(ctx,input,expected),
          ['statement','copyright','aiDeclared'],s=>s.statement===expected&&s.copyright!=='original',
          {key:'statement',expected:{statement:expected,copyright:input.ai_generated?'':'repost',aiDeclared:input.ai_generated}}))return answer('user_editing','B 站创作声明尚未选定，草稿已保留。');
      }
    } else if(state.copyright!=='repost') {
      if(!await mutate(ctx,()=>clickText(page,'转载'),['copyright'],s=>s.copyright==='repost'&&s.hasSource,
        {key:'repost',expected:{copyright:'repost',hasSource:true}}))return answer('user_editing','B 站转载设置需要核对，已保留当前草稿。');
    }
    state=await inspectBilibili(page);
    if(state.hasSource&&!draft.bilibili.source_done) {
      if(!await mutate(ctx,()=>page.fill(BILIBILI_SELECTORS.source,input.source),['source'],s=>s.source===input.source,
        {key:'source',expected:{source:input.source},complete:{source_done:true}}))return editing();
      draft.bilibili.source_done=true;await checkpoint(ctx);
    }
    if(!draft.bilibili.title_done) {
      if(!await mutate(ctx,()=>page.fill(BILIBILI_SELECTORS.title,input.title),['title'],s=>s.title===input.title,
        {key:'title',expected:{title:input.title},complete:{title_done:true}}))return editing();
      draft.bilibili.title_done=true;await checkpoint(ctx);
    }
    if(!draft.bilibili.body_done) {
      if(!await mutate(ctx,async()=>{
        const isTextarea=await page.evaluate(selector=>document.querySelector(selector)?.tagName==='TEXTAREA',BILIBILI_SELECTORS.editor);
        if(isTextarea)await page.fill(BILIBILI_SELECTORS.editor,input.text);
        else {await page.focus(BILIBILI_SELECTORS.editor);await page.keyboard.paste({text:input.text});}
      },['text'],s=>s.text===input.text,{key:'body',expected:{text:input.text},complete:{body_done:true}}))return editing();
      draft.bilibili.body_done=true;await checkpoint(ctx);
    }
    if(state.hasStatement&&!draft.bilibili.native_tags_cleared) {
      const autoTags=draft.bilibili.native_auto_tags||[];
      for(let i=draft.bilibili.native_tags_removed||0;i<autoTags.length;i++) {
        const tag=autoTags[i];
        state=await inspectBilibili(page);
        if(!unchanged(state,draft))return editing();
        const expected=[...state.tags];const index=expected.indexOf(tag);
        if(index<0)return editing();expected.splice(index,1);
        if(!await mutate(ctx,async()=>{
          const marked=await page.evaluate(text=>{
            const matches=[...document.querySelectorAll('#tag-container .tag-pre-wrp .label-item-v2-container')]
              .filter(e=>e.querySelector('.label-item-v2-content')?.textContent.trim()===text);
            if(matches.length!==1)return false;
            const close=matches[0].querySelector('.close');if(!close)return false;
            document.querySelectorAll('[data-xpicks-bilibili-remove-tag]').forEach(e=>e.removeAttribute('data-xpicks-bilibili-remove-tag'));
            close.setAttribute('data-xpicks-bilibili-remove-tag','true');return true;
          },tag);
          if(!marked)return false;
          await page.click('[data-xpicks-bilibili-remove-tag=true]');return true;
        },['tags'],s=>JSON.stringify(s.tags)===JSON.stringify(expected),
          {key:'remove-tag',expected:{tags:expected},complete:{native_tags_removed:i+1}}))return editing();
        draft.bilibili.native_tags_removed=i+1;await checkpoint(ctx);
      }
      draft.bilibili.native_tags_cleared=true;await checkpoint(ctx);
    }
    for(const tag of input.tags) {
      state=await inspectBilibili(page);
      if(!unchanged(state,draft))return editing();
      if(state.tags.includes(tag))continue;
      const expected=[...state.tags,tag];
      if(!await mutate(ctx,async()=>{await page.fill(BILIBILI_SELECTORS.tags,tag);await page.press(BILIBILI_SELECTORS.tags,'Enter');},
        ['tags','tagInput'],s=>JSON.stringify(s.tags)===JSON.stringify(expected)&&!s.tagInput,
        {key:'add-tag',expected:{tags:expected,tagInput:''},intermediate:{tagInput:[tag]}}))return editing();
    }
    state=await inspectBilibili(page);
    if(!unchanged(state,draft))return editing();
    if(!state.hasCategory)return answer('user_editing','B 站分区控件尚未核对，请在平台选择合适的分区。');
    const retainedCategory=draft.bilibili.cover_done&&draft.bilibili.cover_receipt?.category===state.category;
    if(state.hasStatement&&!retainedCategory&&state.category!==input.nativeCategory) {
      if(!await mutate(ctx,async()=>{
        await page.click(BILIBILI_SELECTORS.category);
        await page.waitForFunction(label=>[...document.querySelectorAll('.video-human-type .drop-list-v2-item')]
          .some(e=>e.getBoundingClientRect().width>0&&e.getAttribute('title')===label),input.nativeCategory,{timeout:10000});
        return clickText(page,input.nativeCategory);
      },['category'],s=>s.category===input.nativeCategory,{key:'category',expected:{category:input.nativeCategory}}))return answer('user_editing','B 站分区尚未选定，草稿已保留。');
    } else if(!state.hasStatement&&!categoryReady(state)) {
      if(!await mutate(ctx,async()=>await clickText(page,'请选择分区')&&await clickText(page,input.category),['category'],s=>s.category===input.category,
        {key:'category',expected:{category:input.category}}))return answer('user_editing','请在 B 站草稿选择合适的分区后继续。');
    }
    state=await inspectBilibili(page);
    if(!state.hasStatement&&input.ai_generated&&!state.aiDeclared) {
      if(!await mutate(ctx,async()=>await clickText(page,'含AI生成内容')||await clickText(page,'由AI生成'),['aiDeclared'],s=>s.aiDeclared,
        {key:'ai-declaration',expected:{aiDeclared:true}}))return answer('user_editing','请在 B 站草稿核对 AI 内容声明。');
    }
    const coverResult=await applyCover(input,ctx);if(coverResult)return coverResult;
    state=await inspectBilibili(page);
    if(pause(state))return pause(state);
    if(!unchanged(state,draft))return editing();
    if(!draftReady(state,input))return answer('user_editing',state.errors[0]||'B 站草稿尚未就绪，请在平台查看。');
    draft.ready=true;await checkpoint(ctx,state);return answer('ready');
  }catch(error){return {...answer(workspaceInterrupted(error)||human(error)||draft.bilibili?'user_editing':'error',error?.message||'B 站备稿失败，已保留进度。'),...interruption(error)};}
}
// Only the invocation that created this lock may release it, and only before
// entering the browser input API. A prior process's lock remains ambiguous.
async function releaseBeforeClick(ctx) {
  const {draft}=ctx,job=draft.bilibili;
  const lock={submission_started:draft.submission_started,submission_started_at:draft.submission_started_at};
  const receipt={submission_url:job.submission_url,before_receipt:job.before_receipt};
  delete draft.submission_started;delete draft.submission_started_at;
  delete job.submission_url;delete job.before_receipt;
  try {
    if(await ctx.saveDraft()===false)throw new Error('B 站未提交状态未能保存。');
    return true;
  }catch {
    // A failed rollback may have left the durable lock behind. Retain it in
    // memory too; a later invocation cannot infer that no input was dispatched.
    Object.assign(draft,lock);Object.assign(job,receipt);return false;
  }
}
export async function publishBilibili(data,ctx) {
  if(data?.confirm_publish!==true)return answer('error','请在选题工具明确确认发布到 B 站。');
  const {page,draft}=ctx;
  if(draft.published)return answer('published',null,draft.url);
  if(draft.submission_started)return confirmSubmission(ctx);
  let clickAttempted=false;
  try {
    const input=validateBilibiliInput(data),state=await inspectBilibili(page);
    if(pause(state))return pause(state);
    if(!draft.ready||draft.bilibili?.request_hash!==input.request_hash)return answer('error','请先准备 B 站草稿。');
    if(!state.isCreator||!unchanged(state,draft)||state.success)return editing();
    if(!draftReady(state,input))return answer('user_editing',state.errors[0]||'B 站草稿尚未就绪，暂未提交。');
    draft.submission_started=true;draft.submission_started_at=new Date().toISOString();
    draft.bilibili.submission_url=state.url;draft.bilibili.before_receipt=state.receiptSignature;
    if(await ctx.saveDraft()===false)throw new Error('B 站提交状态未能保存，已停止操作。');
    // Saving the durable lock can take time. A changed draft or permission gate must
    // never be submitted merely because the earlier inspection was ready.
    const finalState=await inspectBilibili(page);
    // A result appearing now may be the user's own submission. Keep that evidence
    // locked for receipt verification even though this invocation sent no input.
    if(finalState.success)return confirmSubmission(ctx);
    if(pause(finalState)||!finalState.isCreator||!unchanged(finalState,draft)||!draftReady(finalState,input)) {
      const outcome=pause(finalState)||answer('user_editing','B 站草稿在提交前发生变化，尚未提交，请核对后重试。');
      return await releaseBeforeClick(ctx)?outcome:
        answer('uncertain','B 站尚未提交，但未能保存恢复状态，请在平台核对。');
    }
    // Once the browser call starts, even a thrown error may follow real input.
    clickAttempted=true;
    await page.click(BILIBILI_SELECTORS.publish);
    await page.waitForFunction(()=>/投稿成功|稿件投递成功|稿件提交成功|发布成功|安全验证|投稿失败/.test(document.body.innerText)
      && ![...document.querySelectorAll('input[placeholder*="标题"]')].some(e=>e.getBoundingClientRect().width>0&&e.getBoundingClientRect().height>0),
      undefined,{timeout:25000}).catch(ordinaryTimeout);
    return confirmSubmission(ctx);
  }catch(error) {
    if(draft.submission_started&&!clickAttempted&&await releaseBeforeClick(ctx)) {
      return {...answer(workspaceInterrupted(error)||human(error)?'user_editing':'error',
        'B 站尚未提交，可以重试。'+(error?.message||'投稿前检查失败。')),...interruption(error)};
    }
    if(draft.submission_started)return {...answer('uncertain','B 站投稿结果待核对，请到平台检查，系统不会重复提交。'),...interruption(error)};
    return {...answer(workspaceInterrupted(error)||human(error)?'user_editing':'error',error?.message||'B 站投稿前检查失败，尚未提交。'),...interruption(error)};
  }
}
