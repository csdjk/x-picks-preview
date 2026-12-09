// Bilibili Creator adapter. The caller owns the task Space and durable job.
// Only explicit publish calls can submit. External curated footage is always a repost.
// The native upload field was inspected; remaining editor selectors await a live form check.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const BILIBILI_ENTRY_URL = 'https://member.bilibili.com/platform/upload/video/frame';
export const BILIBILI_REVIEW_URL = 'https://member.bilibili.com/platform/upload-manager/article';
export const BILIBILI_SELECTORS = Object.freeze({
  upload: '.bcc-upload-wrapper input[type=file][accept*=".mp4"]',
  title: 'input[placeholder*="标题"]',
  editor: 'textarea[placeholder*="简介"],textarea[placeholder*="描述"],[contenteditable=true][data-placeholder*="简介"]',
  tags: 'input[placeholder*="标签"]',
  source: 'input[placeholder*="转载"],input[placeholder*="来源"]',
  publish: '[data-xpicks-bilibili-publish="true"]',
});
const clean = value => String(value || '').replace(/\r\n?/g, '\n').replace(/\u00a0/g, ' ').replace(/[ \t]+\n/g, '\n').trim();
const hash = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
const answer = (state, message, url) => ({state, ...(message ? {message} : {}), ...(url ? {url} : {})});
const editing = () => answer('user_editing', 'B 站草稿已有修改，已保留，请先在平台查看。');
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
  const category = tags.some(t => /游戏|game/i.test(t)) ? '单机游戏' : '计算机技术';
  return {title, text, tags, source, media_file, cover_file, category, ai_generated: data.ai_generated === true,
    request_hash: hash([data.draft_key || '', title, text, tags, source, media_file, stat.size, stat.mtimeMs, cover_file, data.ai_generated === true])};
}

export async function inspectBilibili(page) {
  return page.evaluate(() => {
    const clean = text => String(text || '').replace(/\r\n?/g, '\n').replace(/\u00a0/g, ' ').replace(/[ \t]+\n/g, '\n').trim();
    const visible = e => !!e && getComputedStyle(e).display !== 'none' && getComputedStyle(e).visibility !== 'hidden'
      && e.getBoundingClientRect().width > 0 && e.getBoundingClientRect().height > 0;
    const one = selectors => {
      const nodes = [...document.querySelectorAll(selectors)].filter(visible);
      return nodes.length === 1 ? nodes[0] : null;
    };
    const title = one('input[placeholder*="标题"]');
    const editor = one('textarea[placeholder*="简介"],textarea[placeholder*="描述"],[contenteditable=true][data-placeholder*="简介"]');
    const source = one('input[placeholder*="转载"],input[placeholder*="来源"]');
    const tagInput = one('input[placeholder*="标签"]');
    const body = document.body.innerText || '';
    const isCreator = location.hostname === 'member.bilibili.com';
    const login = /passport\.bilibili\.com/.test(location.hostname) || (!document.querySelector('.bcc-upload-wrapper') && !title && /扫码登录|密码登录|短信登录/.test(body));
    const challenge = /请完成安全验证|请完成验证|滑动滑块|点击完成验证|安全校验/.test(body);
    const errors = [...document.querySelectorAll('[role=alert],.bcc-message,.bcc-form-item-error,.error-text')].filter(visible)
      .map(e => clean(e.innerText)).filter(t => /失败|错误|异常|超出|不支持|必填|不能为空|至少|请填写/.test(t));
    const videoItems = [...document.querySelectorAll('.upload-file-item,.file-item,.video-item')].filter(visible);
    const fileNames = videoItems.map(e => clean(e.querySelector('.file-name,.filename,.name')?.textContent || '')).filter(Boolean);
    const uploadText = videoItems.map(e => e.innerText).join('\n');
    const uploadBusy = /上传中|转码中|处理中|等待上传/.test(uploadText);
    const uploadFailed = /上传失败|上传出错/.test(uploadText);
    if (uploadFailed) errors.push('B 站视频上传失败，请在原草稿重试。');
    const video = document.querySelector('video');
    const tagNodes = [...document.querySelectorAll('.tag-item .tag-text,.tag-item .label,.tag-item .tag-name,.tag-label')].filter(visible);
    const tags = tagNodes.map(e => clean(e.textContent).replace(/^#/, '')).filter(Boolean);
    const radioNodes = [...document.querySelectorAll('label,.check-radio,.copyright-item,[role=radio]')].filter(visible);
    const repostNode = radioNodes.find(e => clean(e.innerText) === '转载');
    const originalNode = radioNodes.find(e => /^(自制|原创)$/.test(clean(e.innerText)));
    const checked = e => !!e && (e.querySelector('input:checked') || e.getAttribute('aria-checked') === 'true' || /(?:^|\s)(?:is-)?(?:checked|active|selected)(?:\s|$)/.test(e.className || ''));
    const copyright = checked(repostNode) ? 'repost' : checked(originalNode) ? 'original' : '';
    const categoryNode = one('.select-item-cont,.type-item-cont,.partition-select,.select-item.selected');
    const categoryText = clean(categoryNode?.innerText);
    const category = /请选择|选择分区/.test(categoryText) ? '' : categoryText;
    const declaration = [...document.querySelectorAll('label,[role=checkbox],.check-radio')].filter(visible)
      .filter(e => /AI生成|AI创作|人工智能生成/.test(e.innerText || '')).find(checked);
    const cover = document.querySelector('.cover-image img,.cover-preview img,.cover-main img');
    const coverSignature = cover?.src || document.querySelector('.cover-image,.cover-preview')?.style.backgroundImage || '';
    const coverOpen = [...document.querySelectorAll('[role=dialog],.bcc-dialog,.cover-editor')].some(e => visible(e) && /封面/.test(e.innerText));
    const controlName=e=>e.name||e.getAttribute('aria-label')||clean(e.closest('label')?.innerText||e.parentElement.innerText).slice(0,80);
    const settings = [...document.querySelectorAll('input[type=checkbox],input[type=radio],[role=switch],select,input[type=datetime-local],input[placeholder*="发布时间"]')]
      .filter(e => visible(e) || visible(e.parentElement))
      .filter(e => !/^(自制|原创|转载)$/.test(clean(e.closest('label')?.innerText||e.parentElement.innerText))
        && !/AI生成|AI创作|人工智能生成/.test(clean(e.closest('label')?.innerText||e.parentElement.innerText)))
      .map(e => [controlName(e),e.matches('select,input[type=datetime-local],input[placeholder*="发布时间"]')?e.value:e.checked??e.getAttribute('aria-checked')]);
    const safeInitialSettings=settings.every(([,value])=>value===false||value==='false'||value===''||value===null);
    const cropOpen=[...document.querySelectorAll('[role=dialog],.bcc-dialog,.cover-editor')].some(e=>visible(e)&&/裁剪封面|裁剪图片/.test(e.innerText));
    const userCoverSelected=[...document.querySelectorAll('input[type=file]')].some(e=>/image|\.png|\.jpg/.test(e.accept)&&e.files?.length);
    const submit = [...document.querySelectorAll('button,.submit-btn')].filter(visible).filter(e => /^(立即投稿|投稿|发布)$/.test(clean(e.innerText)));
    const submitNode = submit.length === 1 ? submit[0] : null;
    if (submitNode) submitNode.setAttribute('data-xpicks-bilibili-publish','true');
    const successNodes = [...document.querySelectorAll('[role=status],[role=alert],.success-title,.success-msg')].filter(visible)
      .filter(e => !e.closest('[contenteditable],textarea') && /^(投稿成功|稿件提交成功|发布成功)[！!。.\s]*$/.test(clean(e.innerText)));
    const success = successNodes.length > 0 || (!title && /\/upload\/(?:video\/)?success/.test(location.pathname) && /投稿成功|稿件提交成功/.test(body));
    const receiptScope=successNodes[0]?.closest('.success-panel,.success-page,.publish-success,[role=dialog]');
    const receiptTitle=clean(receiptScope?.querySelector('.video-title,.title-text')?.textContent);
    const receiptSignature=success?JSON.stringify([location.href,successNodes.map(e=>clean(e.innerText)),receiptTitle]):'';
    const resultLink = success ? [...document.querySelectorAll('a[href]')].find(e => /^https:\/\/www\.bilibili\.com\/video\/(?:BV|av)[A-Za-z0-9]+/.test(e.href))?.href : '';
    return {url:location.href,isCreator,login,challenge,success,resultLink,receiptTitle,receiptSignature,token:document.documentElement.getAttribute('data-xpicks-bilibili-token') || '',
      title:clean(title?.value),text:clean(editor?.value ?? editor?.innerText),source:clean(source?.value),tags,tagInput:clean(tagInput?.value),copyright,category,
      hasTitle:!!title,hasEditor:!!editor,hasSource:!!source,hasTags:!!tagInput,hasCategory:!!categoryNode,
      aiDeclared:!!declaration,mediaPresent:videoItems.length>0 || !!video,mediaReady:videoItems.length===1 && !uploadBusy && !uploadFailed,
      fileNames,uploadBusy,uploadFailed,mediaSignature:JSON.stringify([fileNames,video?.currentSrc || video?.src || '',videoItems.length]),
      coverSignature,coverReady:!!cover&&visible(cover)&&cover.complete&&cover.naturalWidth>=32&&cover.naturalHeight>=32,coverOpen,cropOpen,userCoverSelected,
      settingsEmpty:settings.length===0,safeInitialSettings,settingsSignature:JSON.stringify(settings),submitEnabled:!!submitNode && !submitNode.disabled && submitNode.getAttribute('aria-disabled')!=='true',errors};
  });
}

const protectedFields=['title','text','source','tags','tagInput','copyright','category','aiDeclared','mediaSignature','coverSignature','settingsSignature'];
const captured=state=>Object.fromEntries(protectedFields.map(k=>[k,state[k]]));
async function checkpoint(ctx,state) {
  if(state)ctx.draft.bilibili.last=captured(state);
  await ctx.saveDraft();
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
async function mutate(ctx,action,allow,expected) {
  const before=await inspectBilibili(ctx.page);
  if(pause(before)||!unchanged(before,ctx.draft))return false;
  if(await action()===false)return false;
  const after=await inspectBilibili(ctx.page);
  if(pause(after)||!unchanged(after,ctx.draft,allow)||!expected(after))return false;
  await checkpoint(ctx,after);return true;
}
async function waitMedia(page) {
  await page.waitForFunction(()=>{
    const body=document.body.innerText||'';
    return /上传完成|上传成功|上传失败/.test(body)||/安全验证|扫码登录/.test(body);
  },undefined,{timeout:50000}).catch(()=>{});
  return inspectBilibili(page);
}
function matchingFile(state,input) {
  const base=path.basename(input.media_file),stem=path.basename(input.media_file,path.extname(input.media_file));
  return !state.userCoverSelected&&(!state.fileNames.length||state.fileNames.length===1&&[base,stem].includes(state.fileNames[0]));
}
function firstUploadState(state,input,draft) {
  const last=draft.bilibili.last,autoTitle=path.basename(input.media_file,path.extname(input.media_file));
  return state.token===draft.token&&matchingFile(state,input)
    &&(state.title===last.title||state.title===autoTitle)
    &&['text','source','tags','tagInput','category','aiDeclared'].every(k=>JSON.stringify(state[k])===JSON.stringify(last[k]))
    &&(state.copyright===last.copyright||!last.copyright&&state.copyright==='original')
    &&(state.settingsSignature===last.settingsSignature||draft.bilibili.settings_were_empty&&state.safeInitialSettings);
}
const categoryReady=state=>state.hasCategory&&!!state.category&&!/请选择|选择分区/.test(state.category);
const draftReady=(state,input)=>state.mediaReady&&!state.uploadBusy&&state.submitEnabled&&!state.coverOpen&&!state.cropOpen
  &&state.coverReady&&!state.errors.length&&categoryReady(state)&&state.copyright==='repost'
  &&state.source===input.source&&state.title===input.title&&state.text===input.text
  &&JSON.stringify(state.tags)===JSON.stringify(input.tags)&&!state.tagInput&&(!input.ai_generated||state.aiDeclared);
async function applyCover(input,ctx) {
  if(!input.cover_file||ctx.draft.bilibili.cover_done)return null;
  const {page,draft}=ctx;
  let state=await inspectBilibili(page);
  if(!unchanged(state,draft))return editing();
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
  await page.waitForFunction(()=>[...document.querySelectorAll('button')].some(e=>/^(完成|确定|确认)$/.test(e.textContent.trim())&&!e.disabled),undefined,{timeout:15000}).catch(()=>{});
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
    const matched=state.receiptTitle?state.receiptTitle===job?.expected_title:
      state.token===ctx.draft.token&&state.url===job?.submission_url&&!state.hasEditor;
    if(state.isCreator&&fresh&&matched&&job?.submission_url) {
      ctx.draft.published=true;ctx.draft.ready=false;ctx.draft.url=state.resultLink||BILIBILI_REVIEW_URL;await ctx.saveDraft();
      return answer('published','已提交 B 站，审核结果可在平台查看。',ctx.draft.url);
    }
  }catch {}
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
      await page.waitForFunction(()=>document.querySelector('.bcc-upload-wrapper input[type=file]')||/扫码登录|密码登录/.test(document.body.innerText),undefined,{timeout:25000}).catch(()=>{});
      state=await inspectBilibili(page);
    }
    if(pause(state))return pause(state);
    if(!state.isCreator||!/\/platform\/upload/.test(state.url))return editing();
    if(draft.bilibili?.request_hash&&draft.bilibili.request_hash!==input.request_hash)return editing();
    if(draft.bilibili) {
      if(!draft.token||state.token!==draft.token)return editing();
      if(draft.bilibili.upload_started&&!draft.bilibili.media_recorded) {
        if(draft.bilibili.metadata_seeded) {
          if(!unchanged(state,draft,['mediaSignature','coverSignature'])||!matchingFile(state,input))return editing();
        } else if(!firstUploadState(state,input,draft))return editing();
      } else if(!unchanged(state,draft))return editing();
    } else {
      if(state.title||state.text||state.mediaPresent||state.source||state.tags.length||state.tagInput||state.coverOpen||state.aiDeclared)return editing();
      draft.token||=crypto.randomBytes(16).toString('hex');
      draft.bilibili={request_hash:input.request_hash,expected_title:input.title,settings_were_empty:state.settingsEmpty};
      draft.ready=false;
      await page.evaluate(token=>document.documentElement.setAttribute('data-xpicks-bilibili-token',token),draft.token);
      state.token=draft.token;await checkpoint(ctx,state);
    }
    if(draft.ready)return draftReady(state,input)?answer('ready'):answer('user_editing',state.errors[0]||'B 站草稿还需核对，请在平台查看。');
    if(!draft.bilibili.upload_started) {
      draft.bilibili.upload_started=true;await checkpoint(ctx);
      await page.setInputFiles(BILIBILI_SELECTORS.upload,[input.media_file]);
    }
    if(!draft.bilibili.metadata_seeded) {
      state=await inspectBilibili(page);
      if(!state.hasTitle||!state.hasEditor) {
        await page.waitForFunction(()=>document.querySelector('input[placeholder*="标题"]')||/安全验证|扫码登录/.test(document.body.innerText),undefined,{timeout:15000}).catch(()=>{});
        state=await inspectBilibili(page);
      }
      if(pause(state))return pause(state);
      if(!state.hasTitle||!state.hasEditor)return answer('user_editing','B 站编辑表单尚未就绪，已保留上传进度。');
      if(!firstUploadState(state,input,draft))return editing();
      draft.bilibili.metadata_seeded=true;await checkpoint(ctx,state);
    }
    if(!draft.bilibili.media_recorded) {
      state=await waitMedia(page);
      if(pause(state))return pause(state);
      if(!unchanged(state,draft,['mediaSignature','coverSignature'])||!matchingFile(state,input))return editing();
      if(state.errors.length)return answer('user_editing',state.errors[0]);
      if(!state.mediaReady)return answer('user_editing','B 站视频仍在上传或处理，已保留进度，请稍后继续。');
      draft.bilibili.media_recorded=true;await checkpoint(ctx,state);
    }
    state=await inspectBilibili(page);
    if(!unchanged(state,draft))return editing();
    if(state.copyright!=='repost') {
      if(!await mutate(ctx,()=>clickText(page,'转载'),['copyright'],s=>s.copyright==='repost'&&s.hasSource))return answer('user_editing','B 站转载设置需要核对，已保留当前草稿。');
    }
    if(!draft.bilibili.source_done) {
      if(!await mutate(ctx,()=>page.fill(BILIBILI_SELECTORS.source,input.source),['source'],s=>s.source===input.source))return editing();
      draft.bilibili.source_done=true;await checkpoint(ctx);
    }
    if(!draft.bilibili.title_done) {
      if(!await mutate(ctx,()=>page.fill(BILIBILI_SELECTORS.title,input.title),['title'],s=>s.title===input.title))return editing();
      draft.bilibili.title_done=true;await checkpoint(ctx);
    }
    if(!draft.bilibili.body_done) {
      if(!await mutate(ctx,async()=>{
        const isTextarea=await page.evaluate(selector=>document.querySelector(selector)?.tagName==='TEXTAREA',BILIBILI_SELECTORS.editor);
        if(isTextarea)await page.fill(BILIBILI_SELECTORS.editor,input.text);
        else {await page.focus(BILIBILI_SELECTORS.editor);await page.keyboard.paste({text:input.text});}
      },['text'],s=>s.text===input.text))return editing();
      draft.bilibili.body_done=true;await checkpoint(ctx);
    }
    for(const tag of input.tags) {
      state=await inspectBilibili(page);
      if(!unchanged(state,draft))return editing();
      if(state.tags.includes(tag))continue;
      const expected=[...state.tags,tag];
      if(!await mutate(ctx,async()=>{await page.fill(BILIBILI_SELECTORS.tags,tag);await page.press(BILIBILI_SELECTORS.tags,'Enter');},
        ['tags','tagInput'],s=>JSON.stringify(s.tags)===JSON.stringify(expected)&&!s.tagInput))return editing();
    }
    state=await inspectBilibili(page);
    if(!unchanged(state,draft))return editing();
    if(!state.hasCategory)return answer('user_editing','B 站分区控件尚未核对，请在平台选择合适的分区。');
    if(!categoryReady(state)) {
      if(!await mutate(ctx,async()=>await clickText(page,'请选择分区')&&await clickText(page,input.category),['category'],s=>s.category===input.category))return answer('user_editing','请在 B 站草稿选择合适的分区后继续。');
    }
    state=await inspectBilibili(page);
    if(input.ai_generated&&!state.aiDeclared) {
      if(!await mutate(ctx,async()=>await clickText(page,'含AI生成内容')||await clickText(page,'由AI生成'),['aiDeclared'],s=>s.aiDeclared))return answer('user_editing','请在 B 站草稿核对 AI 内容声明。');
    }
    const coverResult=await applyCover(input,ctx);if(coverResult)return coverResult;
    state=await inspectBilibili(page);
    if(pause(state))return pause(state);
    if(!unchanged(state,draft))return editing();
    if(!draftReady(state,input))return answer('user_editing',state.errors[0]||'B 站草稿尚未就绪，请在平台查看。');
    draft.ready=true;await checkpoint(ctx,state);return answer('ready');
  }catch(error){return answer(human(error)||draft.bilibili?'user_editing':'error',error?.message||'B 站备稿失败，已保留进度。');}
}
export async function publishBilibili(data,ctx) {
  if(data?.confirm_publish!==true)return answer('error','请在选题工具明确确认发布到 B 站。');
  const {page,draft}=ctx;
  if(draft.published)return answer('published',null,draft.url);
  if(draft.submission_started)return confirmSubmission(ctx);
  try {
    const input=validateBilibiliInput(data),state=await inspectBilibili(page);
    if(pause(state))return pause(state);
    if(!draft.ready||draft.bilibili?.request_hash!==input.request_hash)return answer('error','请先准备 B 站草稿。');
    if(!state.isCreator||!unchanged(state,draft)||state.success)return editing();
    if(!draftReady(state,input))return answer('user_editing',state.errors[0]||'B 站草稿尚未就绪，暂未提交。');
    draft.submission_started=true;draft.submission_started_at=new Date().toISOString();
    draft.bilibili.submission_url=state.url;draft.bilibili.before_receipt=state.receiptSignature;
    await ctx.saveDraft();
    await page.click(BILIBILI_SELECTORS.publish);
    await page.waitForFunction(()=>/投稿成功|稿件提交成功|发布成功|安全验证|投稿失败/.test(document.body.innerText)&&!document.querySelector('input[placeholder*="标题"]'),undefined,{timeout:25000}).catch(()=>{});
    return confirmSubmission(ctx);
  }catch(error) {
    if(draft.submission_started)return answer('uncertain','B 站投稿结果待核对，请到平台检查，系统不会重复提交。');
    return answer(human(error)?'user_editing':'error',error?.message||'B 站投稿前检查失败，尚未提交。');
  }
}
