// Xiaohongshu Creator adapter. The caller owns page/Space lifecycle.
// Preparation is reversible. publishXhs is called only after an explicit tool UI action.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const XHS_ENTRY_URL = 'https://creator.xiaohongshu.com/publish/publish?source=official';
export const XHS_SELECTORS = Object.freeze({
  title: 'input[placeholder="填写标题会有更多赞哦"]',
  editor: 'div.tiptap.ProseMirror[contenteditable="true"]',
  upload: 'input.upload-input[type="file"]',
  cover: '.cover-plugin-preview .cover > .default',
  coverEntry: '.cover-edit-entry-text',
  coverFile: 'input[aria-label="上传封面图片"]',
  coverModal: '.main-cover-editor-modal',
  publish: 'loc=role:button[name="发布"]',
});

const normalized = value => String(value || '').replace(/\r\n?/g, '\n').replace(/\u00a0/g, ' ').replace(/[ \t]+\n/g, '\n').trim();
const hash = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
const answer = (state, message, url) => ({state, ...(message ? {message} : {}), ...(url ? {url} : {})});
const editing = () => answer('user_editing', '小红书草稿已有修改，已保留；请先查看草稿。');

export function validateXhsInput(data) {
  if (!data || !normalized(data.title)) throw new Error('小红书标题不能为空。');
  const title = normalized(data.title);
  if (title.includes('\n') || [...title].length > 20) throw new Error('小红书标题请控制在 20 字以内。');
  const text = normalized(data.text);
  if (!text) throw new Error('小红书正文不能为空。');
  const tags = [...new Set((data.tags || []).map(tag => normalized(tag).replace(/^#+/, '')))].filter(Boolean);
  if (tags.length > 10 || tags.some(tag => /[\s#]/u.test(tag) || [...tag].length > 30)) {
    throw new Error('小红书话题格式不正确，请使用不含空格的简短话题。');
  }
  if ([...text + (tags.length ? '\n\n' + tags.map(tag => '#' + tag).join(' ') : '')].length > 1000) {
    throw new Error('小红书正文和话题合计超过 1000 字。');
  }
  const kind = String(data.mime || '').startsWith('video/') ? 'video' : String(data.mime || '').startsWith('image/') ? 'image' : '';
  if (!kind) throw new Error('小红书需要视频或图片素材。');
  const media = String(data.media_file || '');
  if (!path.isAbsolute(media) || !fs.existsSync(media) || !fs.statSync(media).isFile()) throw new Error('小红书素材文件不存在，请重新准备素材。');
  const ext = path.extname(media).toLowerCase();
  if (kind === 'image' && !['.jpg', '.jpeg', '.png', '.webp'].includes(ext)) throw new Error('小红书图文素材需要 JPG、PNG 或 WebP 图片。');
  if (kind === 'video' && !['.mp4', '.mov', '.flv', '.f4v', '.mkv', '.rm', '.rmvb', '.m4v', '.mpg', '.mpeg', '.ts'].includes(ext)) {
    throw new Error('这个视频格式暂时不能上传到小红书。');
  }
  const size = fs.statSync(media).size;
  if (size <= 0 || size > (kind === 'video' ? 20 * 1024 ** 3 : 32 * 1024 ** 2)) throw new Error('小红书素材大小不符合要求。');
  const cover = data.cover_file ? String(data.cover_file) : '';
  if (cover && (!path.isAbsolute(cover) || !fs.existsSync(cover) || !fs.statSync(cover).isFile() || !['.jpg', '.jpeg', '.png', '.webp'].includes(path.extname(cover).toLowerCase()))) {
    throw new Error('小红书封面文件不可用。');
  }
  return {title, text, tags, kind, media_file: media, cover_file: cover, ai_generated: data.ai_generated === true,
    request_hash: hash([data.draft_key || '', title, text, tags, kind, media, size, cover, data.ai_generated === true])};
}

// Reads rendered form state only. No cookies, private framework stores or network API calls.
export async function inspectXhs(page) {
  return page.evaluate(() => {
    const visible = e => {
      if (!e || e.getAttribute('aria-hidden') === 'true') return false;
      const s = getComputedStyle(e), r = e.getBoundingClientRect();
      return s.display !== 'none' && s.visibility !== 'hidden' && Number(s.opacity) > .01 && r.width > 0 && r.height > 0;
    };
    const clean = text => String(text || '').replace(/\r\n?/g, '\n').replace(/\u00a0/g, ' ').replace(/[ \t]+\n/g, '\n').trim();
    const editor = document.querySelector('div.tiptap.ProseMirror[contenteditable="true"]');
    const title = document.querySelector('input[placeholder="填写标题会有更多赞哦"]');
    const readNode = node => {
      if (node.nodeType === Node.TEXT_NODE) return node.textContent || '';
      if (node.nodeType !== Node.ELEMENT_NODE) return '';
      if (node.classList.contains('content-hide')) return '';
      if (node.matches('a[data-topic]')) {
        try { return '#' + JSON.parse(node.getAttribute('data-topic')).name; } catch {}
      }
      if (node.tagName === 'BR') return node.classList.contains('ProseMirror-trailingBreak') ? '' : '\n';
      return [...node.childNodes].map(readNode).join('');
    };
    const body = editor ? clean([...editor.childNodes].map(readNode).join('\n')) : '';
    const fileName = clean(document.querySelector('.cover-container .preview-new .name')?.textContent);
    const video = document.querySelector('video');
    const imageItems = [...document.querySelectorAll('.img-preview-area .pr')];
    const videoText = document.querySelector('.cover-container')?.innerText || '';
    const uploadBusy = /上传中|转码中|处理中/.test(videoText)
      || imageItems.some(e => [...e.querySelectorAll('.uploading,[aria-busy="true"]')].some(visible));
    const coverBusy = document.querySelector('.cover-plugin-preview')?.getAttribute('aria-busy') === 'true';
    const custom = [...document.querySelectorAll('xhs-publish-btn')].find(e => e.getAttribute('is-publish') === 'true');
    const legacy = [...document.querySelectorAll('.publish-page-publish-btn button')].find(e => clean(e.textContent) === '发布');
    const errors = [...document.querySelectorAll('.max_suffix,.length-error,.upload-error,[role="alert"],.d-message-content')]
      .filter(visible).map(e => clean(e.innerText)).filter(t => /超|失败|错误|异常|重试|不支持|不能为空|填写|至少|验证码/.test(t));
    if (/上传失败|上传异常/.test(videoText)) errors.push('视频上传失败，请重试。');
    const uploadFailed = /上传失败|上传异常/.test(videoText) || errors.some(t => /上传失败|上传异常/.test(t));
    const url = location.href;
    const isCreator = location.hostname === 'creator.xiaohongshu.com';
    const screenText = document.body.innerText || '';
    const login = /\/login(?:[/?#]|$)/.test(location.pathname)
      || (isCreator && !editor && !document.querySelector('input[type=file]') && /扫码登录|验证码登录|手机号登录/.test(screenText));
    const successNodes = [...document.querySelectorAll('[role="status"],[role="alert"],.d-message-content,[class*="success"]')]
      .filter(visible).filter(e => !e.closest('[contenteditable]') && /^(?:笔记)?发布成功[！!。\s]*$/.test(clean(e.innerText)));
    const success = successNodes.length > 0 || (!editor && /\/publish\/success(?:[/?#]|$)/.test(location.pathname) && /发布成功/.test(screenText));
    const resultLink = success ? [...document.querySelectorAll('a[href]')].find(e => !e.closest('[contenteditable]') && /https:\/\/(?:www\.)?xiaohongshu\.com\/(?:explore|discovery\/item)\//.test(e.href))?.href : '';
    const declaration = clean(document.querySelector('[aria-label="内容类型声明"]')?.innerText);
    const checkboxes = [...document.querySelectorAll('input[type=checkbox]')].map(e => e.checked);
    const settings = [...document.querySelectorAll('.d-select-wrapper')].map(e => clean(e.innerText));
    const cover = document.querySelector('.cover-plugin-preview .cover > .default')?.style.backgroundImage || '';
    const mediaPresent = Boolean(fileName || imageItems.length || uploadBusy);
    const videoReady = Boolean(fileName && video && (video.currentSrc || video.src) && !uploadBusy);
    const imageReady = imageItems.length > 0 && !uploadBusy
      && imageItems.every(e => e.querySelector('img')?.complete && e.querySelector('img')?.naturalWidth > 0);
    return {
      url, isCreator, login, success, resultLink,
      token: document.documentElement.getAttribute('data-xpicks-xhs-token') || '',
      hasEditor: Boolean(editor), hasTitle: Boolean(title),
      title: clean(title?.value), text: body,
      fileName, imageCount: imageItems.length, mediaPresent, mediaReady: videoReady || imageReady, uploadBusy, uploadFailed, coverBusy,
      mediaSignature: JSON.stringify([fileName, video?.currentSrc || video?.src || '', imageItems.map(e => e.querySelector('img')?.src || '')]),
      coverSignature: cover, settingsSignature: JSON.stringify([declaration, checkboxes, settings]),
      declaration, coverOpen: Boolean([...document.querySelectorAll('.main-cover-editor-modal')].find(visible)),
      submitEnabled: custom ? custom.getAttribute('submit-disabled') === 'false' && custom.getAttribute('submit-loading') !== 'true'
        : Boolean(legacy && !legacy.disabled && legacy.getAttribute('aria-disabled') !== 'true'),
      errors,
      uploadAccept: document.querySelector('input.upload-input[type=file]')?.accept || '',
    };
  });
}

async function checkpoint(ctx, state = null) {
  if (state) {
    ctx.draft.xhs.last_title = state.title;
    ctx.draft.xhs.last_text = state.text;
  }
  await ctx.saveDraft();
}

function unchanged(state, draft, media = false) {
  const x = draft.xhs || {};
  return state.token === draft.token
    && state.title === (x.last_title || '') && state.text === (x.last_text || '')
    && (!media || !x.media_signature || state.mediaSignature === x.media_signature)
    && (!x.cover_done || !x.cover_signature || state.coverSignature === x.cover_signature)
    && (!draft.ready || !x.settings_signature || state.settingsSignature === x.settings_signature);
}

async function waitMedia(page, timeout = 180000) {
  // Individual waits stay bounded; no fixed sleeps and no second upload on a slow connection.
  const end = Date.now() + timeout;
  do {
    const state = await inspectXhs(page);
    if (state.login || state.errors.length || state.mediaReady) return state;
    await page.waitForFunction(() => {
      const box = document.querySelector('.cover-container');
      const video = document.querySelector('video');
      const images = [...document.querySelectorAll('.img-preview-area .pr')];
      const vis = e => e.getBoundingClientRect().width > 0 && getComputedStyle(e).display !== 'none';
      const busy = /上传中|转码中|处理中/.test(box?.innerText || '')
        || images.some(e => [...e.querySelectorAll('.uploading,[aria-busy="true"]')].some(vis));
      return /上传失败|上传异常/.test(box?.innerText || '') || (!busy && (
        (box?.querySelector('.preview-new .name') && video && (video.currentSrc || video.src))
        || (images.length && images.every(e => e.querySelector('img')?.complete && e.querySelector('img')?.naturalWidth > 0))
      ));
    }, undefined, {timeout: Math.min(30000, Math.max(1000, end - Date.now()))}).catch(() => {});
  } while (Date.now() < end);
  return inspectXhs(page);
}

async function selectUploadTab(page, kind) {
  const state = await inspectXhs(page);
  const matches = kind === 'video' ? /mp4|video/i.test(state.uploadAccept) : /jpg|png|image/i.test(state.uploadAccept);
  if (matches) return true;
  const found = await page.evaluate(label => {
    const nodes = [...document.querySelectorAll('.creator-tab')].filter(e => {
      const r = e.getBoundingClientRect(), s = getComputedStyle(e);
      return e.textContent.trim() === label && e.getAttribute('aria-hidden') !== 'true'
        && Number(s.opacity) > .01 && r.width > 0 && r.height > 0 && r.right > 0 && r.bottom > 0;
    });
    if (nodes.length !== 1) return false;
    nodes[0].setAttribute('data-xpicks-upload-tab', 'selected');
    return true;
  }, kind === 'video' ? '上传视频' : '上传图文');
  if (!found) return false;
  await page.click('[data-xpicks-upload-tab="selected"]');
  await page.waitForFunction(kind => {
    const accept = document.querySelector('input.upload-input[type=file]')?.accept || '';
    return kind === 'video' ? /mp4|video/i.test(accept) : /jpg|png|image/i.test(accept);
  }, kind, {timeout: 15000});
  return true;
}

async function applyCover(input, ctx) {
  const {page, draft} = ctx, x = draft.xhs;
  if (!input.cover_file || input.kind !== 'video' || x.cover_done) return;
  x.cover_started = true;
  await checkpoint(ctx);
  if (!(await inspectXhs(page)).coverOpen) {
    await page.hover(XHS_SELECTORS.cover);
    await page.click(XHS_SELECTORS.coverEntry);
    await page.waitForSelector(XHS_SELECTORS.coverModal, {timeout: 15000});
  }
  if (!x.cover_uploaded) {
    // Reopening a tool-owned custom cover shows its thumbnail instead of the file input.
    const hasPrevious = await page.evaluate(() => Boolean(document.querySelector('.main-cover-editor-modal .uploaded-thumbnail')));
    if (hasPrevious) await page.click('loc=role:button[name="清除已上传封面"]');
    await page.waitForSelector(XHS_SELECTORS.coverFile, {state: 'attached', timeout: 15000});
    await page.setInputFiles(XHS_SELECTORS.coverFile, [input.cover_file]);
    await page.waitForFunction(() => {
      const e = document.querySelector('.main-cover-editor-modal .uploaded-thumbnail img');
      return e?.complete && e.naturalWidth > 0;
    }, undefined, {timeout: 30000});
    x.cover_uploaded = true;
    await checkpoint(ctx);
  }
  await page.click('loc=role:button[name="完成"]');
  await page.waitForSelector(XHS_SELECTORS.coverModal, {state: 'hidden', timeout: 30000});
  await page.waitForFunction(() => document.querySelector('.cover-plugin-preview')?.getAttribute('aria-busy') !== 'true',
    undefined, {timeout: 15000});
  const state = await inspectXhs(page);
  x.cover_done = true; x.cover_signature = state.coverSignature;
  await checkpoint(ctx, state);
}

async function applyTags(input, ctx) {
  const {page, draft} = ctx, x = draft.xhs;
  for (let index = x.tags_done || 0; index < input.tags.length; index++) {
    const tag = input.tags[index];
    const before = await inspectXhs(page);
    if (!unchanged(before, draft)) return false;
    await page.focus(XHS_SELECTORS.editor);
    await page.keyboard.press('ControlOrMeta+End');
    await page.keyboard.type((index === 0 ? '\n\n' : ' ') + '#' + tag);
    await checkpoint(ctx, await inspectXhs(page));
    // Use existing exact-name topics; never choose a loosely related suggestion or create a topic.
    await page.waitForFunction(tag => [...document.querySelectorAll('#creator-editor-topic-container .item')]
      .some(e => e.querySelector('.name')?.textContent?.trim().toLowerCase() === '#' + tag.toLowerCase()
        && !e.querySelector('.newTopic')), tag, {timeout: 6000}).catch(() => {});
    const found = await page.evaluate(tag => {
      for (const e of document.querySelectorAll('[data-xpicks-topic-match]')) e.removeAttribute('data-xpicks-topic-match');
      const e = [...document.querySelectorAll('#creator-editor-topic-container .item')]
        .find(e => e.querySelector('.name')?.textContent?.trim().toLowerCase() === '#' + tag.toLowerCase() && !e.querySelector('.newTopic'));
      if (!e) return false;
      e.setAttribute('data-xpicks-topic-match', 'true'); return true;
    }, tag);
    if (found) await page.click('[data-xpicks-topic-match="true"]');
    else { await page.keyboard.press('Escape'); await page.keyboard.type(' '); }
    x.tags_done = index + 1;
    await checkpoint(ctx, await inspectXhs(page));
  }
  await page.focus(XHS_SELECTORS.title);
  return true;
}

const aiLabel = '笔记含AI合成内容';
const declarationPicker = '[aria-label="内容类型声明"]';
const declarationOptions = '.declaration-drop-down .d-option-content';

// A sticky xhs-publish-btn can cover the declaration after the cover editor closes.
// Use native locator clicks only after proving the center hits the requested control.
async function clickDeclaration(ctx, option) {
  const {page, draft} = ctx;
  const spec = {token:draft.token, selector:option ? declarationOptions : declarationPicker,
    label:option ? aiLabel : '添加内容类型声明', option};
  const marker = '[data-xpicks-declaration-target="true"]';
  for (let attempt = 0; attempt < 2; attempt++) {
    const located = await page.evaluate(({token, selector, label, option}) => {
      if (!token || document.documentElement.getAttribute('data-xpicks-xhs-token') !== token) return false;
      document.querySelectorAll('[data-xpicks-declaration-target]').forEach(e => e.removeAttribute('data-xpicks-declaration-target'));
      const nodes = [...document.querySelectorAll(selector)].filter(e =>
        e.getBoundingClientRect().width && e.getBoundingClientRect().height
        && (option ? e.textContent.trim() === label : !e.innerText.trim() || e.innerText.trim() === label));
      if (nodes.length !== 1 || nodes[0].closest('xhs-publish-btn')) return false;
      const target = nodes[0];
      target.scrollIntoView({block:option ? 'nearest' : 'center', inline:'nearest', behavior:'instant'});
      target.setAttribute('data-xpicks-declaration-target','true');
      return true;
    }, spec);
    if (!located) return false;
    await page.waitForFunction(({marker, token}) => {
      if (document.documentElement.getAttribute('data-xpicks-xhs-token') !== token) return false;
      const node = document.querySelector(marker);
      if (!node) return false;
      const rect = node.getBoundingClientRect();
      const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
      return !!hit && !hit.closest('xhs-publish-btn') && node.contains(hit);
    }, {marker, token:draft.token}, {timeout:3500});
    const state = await inspectXhs(page);
    if (!state.isCreator || state.login || !unchanged(state,draft,true) || state.coverOpen || state.errors.length
        || state.declaration && state.declaration !== '添加内容类型声明') return false;
    try {
      await page.click(marker);
      return true;
    } catch (error) {
      // This exact pre-dispatch obstruction proves no input was sent.
      if (attempt || !/none can receive input;\s*<xhs-publish-btn\b[^>]*> intercepts pointer events/i.test(error?.message || '')) throw error;
    }
  }
  return false;
}

async function applyDeclaration(input, ctx) {
  if (!input.ai_generated) return true;
  const {page, draft} = ctx;
  const state = await inspectXhs(page);
  if (!unchanged(state,draft,true)) return false;
  if (state.declaration !== aiLabel) {
    if (draft.xhs.ai_done || state.declaration && state.declaration !== '添加内容类型声明') return false;
    const hasOption = ({selector,label}) => [...document.querySelectorAll(selector)].some(e =>
      e.textContent.trim() === label && e.getBoundingClientRect().width > 0 && e.getBoundingClientRect().height > 0);
    const choice = {selector:declarationOptions, label:aiLabel};
    if (!await page.evaluate(hasOption,choice)) {
      if (!await clickDeclaration(ctx,false)) return false;
      await page.waitForFunction(hasOption,choice,{timeout:5000});
    }
    if (!await clickDeclaration(ctx,true)) return false;
    await page.waitForFunction(({selector,label}) => document.querySelector(selector)?.innerText.trim() === label,
      {selector:declarationPicker,label:aiLabel}, {timeout:10000});
    const after = await inspectXhs(page);
    if (after.declaration !== aiLabel || !unchanged(after,draft,true)) return false;
  }
  draft.xhs.ai_done = true;
  await checkpoint(ctx);
  return true;
}

export async function prepareXhs(data, ctx) {
  const {page, draft, saveDraft} = ctx;
  if (!page || !draft || typeof saveDraft !== 'function') throw new Error('小红书适配器缺少草稿上下文。');
  if (draft.published) return answer('published', null, draft.url);
  if (draft.submission_started) return confirmSubmission(ctx);
  try {
    const input = validateXhsInput(data);
    let state = await inspectXhs(page);
    if (state.url === 'about:blank') {
      await page.goto(XHS_ENTRY_URL);
      await page.waitForFunction(() => document.querySelector('input[type=file]') || /扫码登录|验证码登录|手机号登录/.test(document.body.innerText),
        undefined, {timeout: 25000}).catch(() => {});
      state = await inspectXhs(page);
    }
    if (state.login) return answer('login', '请先在小红书创作中心登录。');
    if (!state.isCreator || !/\/publish\/publish(?:[/?#]|$)/.test(state.url)) return editing();
    if (draft.xhs?.request_hash && draft.xhs.request_hash !== input.request_hash) return editing();
    const owned = Boolean(draft.token && state.token === draft.token && draft.xhs);
    if (!owned) {
      if (state.title || state.text || state.mediaPresent || state.coverOpen) return editing();
      draft.token ||= crypto.randomBytes(16).toString('hex');
      draft.xhs = {request_hash: input.request_hash, last_title: '', last_text: '', tags_done: 0};
      draft.ready = false;
      await page.evaluate(token => document.documentElement.setAttribute('data-xpicks-xhs-token', token), draft.token);
      await checkpoint(ctx);
    } else if (!unchanged(state, draft, Boolean(draft.xhs.media_signature))) return editing();
    if (draft.ready) return state.mediaReady && state.submitEnabled && !state.errors.length ? answer('ready') : answer('error', state.errors[0] || '小红书素材仍在处理，请稍后重试。');

    // A later explicit retry may restart a definitively failed upload. A slow/ambiguous
    // upload keeps its existing progress and is never sent a second time.
    if (owned && draft.xhs.upload_started && !draft.xhs.media_signature && state.uploadFailed && !state.uploadBusy && !state.mediaReady) {
      draft.xhs.upload_started = false;
      await checkpoint(ctx);
    }
    if (!draft.xhs.upload_started) {
      if (!await selectUploadTab(page, input.kind)) return answer('error', '未找到小红书素材上传入口。');
      // Tab switching is an in-page transition; restore the ownership marker if its root was replaced.
      await page.evaluate(token => document.documentElement.setAttribute('data-xpicks-xhs-token', token), draft.token);
      draft.xhs.upload_started = true; await checkpoint(ctx);
      await page.setInputFiles(XHS_SELECTORS.upload, [input.media_file]);
    }
    state = await waitMedia(page);
    if (state.login) return answer('login', '小红书登录已失效，请重新登录。');
    if (!unchanged(state, draft)) return editing();
    if (state.errors.length) return answer('error', state.errors[0]);
    if (!state.mediaReady) return answer('error', '小红书素材仍在上传或处理，请稍后重试；已保留当前进度。');
    if (input.kind === 'video' && state.fileName !== path.basename(input.media_file)) return editing();
    if (input.kind === 'image' && state.imageCount !== 1) return editing();
    draft.xhs.media_signature = state.mediaSignature;
    if (!draft.xhs.title_done) {
      await page.fill(XHS_SELECTORS.title, input.title);
      state = await inspectXhs(page);
      if (state.title !== input.title) return answer('error', '小红书标题未完整填入，请查看草稿。');
      draft.xhs.title_done = true; await checkpoint(ctx, state);
    }
    if (!draft.xhs.body_done) {
      if (state.text) return editing();
      await page.focus(XHS_SELECTORS.editor);
      await page.keyboard.paste({text: input.text});
      state = await inspectXhs(page);
      if (state.text !== input.text) return answer('error', '小红书正文未完整填入，请查看草稿。');
      draft.xhs.body_done = true; await checkpoint(ctx, state);
    }
    if (!await applyTags(input, ctx)) return editing();
    await applyCover(input, ctx);
    if (!await applyDeclaration(input, ctx)) return editing();
    state = await inspectXhs(page);
    if (!unchanged(state, draft, true)) return editing();
    if (state.errors.length) return answer('error', state.errors[0]);
    if (!state.mediaReady || state.uploadBusy || state.coverBusy || !state.submitEnabled || state.coverOpen) {
      return answer('error', '小红书正在处理素材，请稍后继续。');
    }
    draft.xhs.media_signature = state.mediaSignature;
    draft.xhs.cover_signature = state.coverSignature;
    draft.xhs.settings_signature = state.settingsSignature;
    draft.xhs.ready_at = new Date().toISOString();
    draft.ready = true;
    await checkpoint(ctx, state);
    return answer('ready');
  } catch (error) {
    return answer('error', error?.message || '小红书准备失败，已保留当前草稿。');
  }
}

async function confirmSubmission(ctx) {
  let state;
  try { state = await inspectXhs(ctx.page); } catch { return answer('uncertain', '小红书已尝试提交，请在笔记管理确认结果，避免重复发布。'); }
  if (state.success) {
    ctx.draft.published = true; ctx.draft.ready = false;
    if (state.resultLink) ctx.draft.url = state.resultLink;
    await ctx.saveDraft();
    return answer('published', null, ctx.draft.url);
  }
  return answer('uncertain', '小红书已尝试提交，请在笔记管理确认结果，避免重复发布。');
}

export async function publishXhs(data, ctx) {
  const {page, draft, saveDraft} = ctx;
  if (data?.confirm_publish !== true) return answer('error', '请在选题工具中确认发布。');
  if (draft.published) return answer('published', null, draft.url);
  if (draft.submission_started) return confirmSubmission(ctx);
  try {
    const input = validateXhsInput(data);
    const state = await inspectXhs(page);
    if (state.login) return answer('login', '请先在小红书创作中心登录。');
    if (!draft.ready || !draft.xhs || draft.xhs.request_hash !== input.request_hash) return answer('error', '请先准备小红书草稿。');
    if (!state.isCreator || !unchanged(state, draft, true)) return editing();
    if (state.errors.length) return answer('error', state.errors[0]);
    if (!state.mediaReady || state.uploadBusy || state.coverBusy || state.coverOpen || !state.submitEnabled) {
      return answer('error', '小红书素材尚未准备完成，暂未提交。');
    }
    // Persist BEFORE clicking. Any failure from here is uncertain and must not be retried automatically.
    draft.submission_started = true;
    draft.submission_started_at = new Date().toISOString();
    await saveDraft();
    try { await page.click(XHS_SELECTORS.publish); }
    catch { return answer('uncertain', '小红书提交结果未确认，请在笔记管理检查，避免重复发布。'); }
    await page.waitForFunction(() => {
      const text = document.body.innerText || '';
      return /发布成功|发布失败|验证码|安全验证/.test(text) && !document.querySelector('div.tiptap.ProseMirror[contenteditable="true"]');
    }, undefined, {timeout: 30000}).catch(() => {});
    return confirmSubmission(ctx);
  } catch (error) {
    if (draft.submission_started) return answer('uncertain', '小红书提交结果未确认，请在笔记管理检查，避免重复发布。');
    return answer('error', error?.message || '小红书未能提交，草稿已保留。');
  }
}
