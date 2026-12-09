// Shared safety and rendered-DOM helpers for Douyin / Kuaishou.
// Observed in the native creator UIs on 2026-12-10. No private APIs or framework stores.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const cleanText = value => String(value ?? '').replace(/\r\n?/g, '\n')
  .replace(/\u200b/g, '').replace(/\u00a0/g, ' ').replace(/[ \t]+\n/g, '\n').trim();
const digest = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
const needsHuman = error => /permission|权限|通知|选择设备|chooser|captcha|verification|验证码|安全验证|实名认证|已有其他作者声明|EGO_.*(?:CONTROL|USER|INACTIVE)|user control|inactive|unassigned/i.test(String(error?.message || error || ''));
const result = (state, message, url) => ({state, ...(message ? {message} : {}), ...(url ? {url} : {})});
export const changed = name => result('user_editing', name + '草稿已有修改，已完整保留，请先查看。');
const fileInfo = (file, label, extensions, limit) => {
  if (!file || !path.isAbsolute(file) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
    throw new Error(label + '文件不存在，请重新准备素材。');
  }
  const stat = fs.statSync(file);
  if (!extensions.includes(path.extname(file).toLowerCase()) || stat.size <= 0 || stat.size > limit) {
    throw new Error(label + '格式或大小不符合要求。');
  }
  return [file, stat.size, stat.mtimeMs];
};

export function validateVideoInput(data, config) {
  if (!data || !String(data.mime || '').startsWith('video/')) throw new Error(config.name + '当前支持视频选题。');
  const title = cleanText(data.title), text = cleanText(data.text);
  if (!title || title.includes('\n') || title.length > 30) throw new Error(config.name + '标题请控制在 30 字以内。');
  if (!text) throw new Error(config.name + '正文不能为空。');
  const tags = [...new Set((data.tags || []).map(t => cleanText(t).replace(/^#+/, '')))].filter(Boolean);
  if (tags.length > 5 || tags.some(t => /[\s#]/u.test(t) || t.length > 20)) throw new Error(config.name + '请使用最多 5 个简短话题。');
  // Kuaishou has one caption field, not a separate title. Match the backend budget exactly.
  const body = config.key === 'kuaishou' && text.split('\n')[0].trim() !== title ? title + '\n\n' + text : text;
  const fullText = body + (tags.length ? '\n\n' + tags.map(t => '#' + t).join(' ') : '');
  if (fullText.length > config.textLimit) throw new Error(config.name + '正文与话题合计超过 ' + config.textLimit + ' 字。');
  if (data.original === true) throw new Error('本工具分享外部作品，不会替素材声明原创。');
  const source = String(data.source_url || '');
  if (source && !/^https?:\/\/\S+$/i.test(source)) throw new Error('素材来源地址不正确。');
  const media = String(data.media_file || '');
  const mediaStat = fileInfo(media, config.name + '视频', ['.mp4', '.mov', '.m4v', '.webm', '.mkv', '.avi', '.flv', '.wmv', '.ts', '.mpg', '.mpeg'], config.maxBytes);
  const cover = String(data.cover_file || '');
  const coverStat = cover ? fileInfo(cover, config.name + '封面', ['.png', '.jpg', '.jpeg', '.webp', '.bmp'], 32 * 1024 ** 2) : null;
  if (config.key === 'douyin' && (cover || data.cover_file_vertical || data.cover_file_horizontal)
    && (!data.cover_file_vertical || !data.cover_file_horizontal)) throw new Error('抖音需要保留完整画面的 3:4 竖封面与 4:3 横封面，请重新准备素材。');
  const coverVertical = config.key === 'douyin' ? String(data.cover_file_vertical || cover) : cover;
  const coverHorizontal = config.key === 'douyin' ? String(data.cover_file_horizontal || cover) : cover;
  const additionalCovers = [coverVertical, coverHorizontal].map(f => f ? fileInfo(f, config.name + '封面', ['.png','.jpg','.jpeg','.webp','.bmp'], 32 * 1024 ** 2) : null);
  const ai_generated = data.ai_generated === true;
  return {title, text: body, tags, fullText, media_file: media, cover_file: cover, ai_generated,
    cover_file_vertical: coverVertical, cover_file_horizontal: coverHorizontal, source_url: source, source_author: String(data.source_author || ''),
    request_hash: digest([config.key, data.draft_key || '', title, body, tags, mediaStat, coverStat, additionalCovers, ai_generated, source, data.source_author || '', false])};
}

// The return value contains only rendered form values, stable media paths and our receipt marker.
export async function inspectVideo(page, config) {
  return page.evaluate(config => {
    const shortvideoState = true;
    const visible = e => !!e && e.getAttribute('aria-hidden') !== 'true'
      && e.checkVisibility({checkOpacity: true, checkVisibilityCSS: true});
    const clean = v => String(v ?? '').replace(/\r\n?/g, '\n').replace(/\u200b/g, '')
      .replace(/\u00a0/g, ' ').replace(/[ \t]+\n/g, '\n').trim();
    const stableURL = value => { if (!value) return ''; try { const u = new URL(value, location.href); return u.protocol === 'blob:' ? u.href : u.origin + u.pathname; } catch { return value || ''; } };
    const editor = document.querySelector(config.selectors.editor);
    const title = config.selectors.title ? document.querySelector(config.selectors.title) : null;
    const readChildren = element => {
      let out = '';
      [...element.childNodes].forEach((node, i) => {
        if (node.nodeType === Node.TEXT_NODE) out += node.textContent || '';
        else if (node.nodeType === Node.ELEMENT_NODE) {
          if (node.tagName === 'BR') { if (!(element.childNodes.length === 1)) out += '\n'; }
          else {
            if (/^(DIV|P)$/.test(node.tagName) && i > 0) out += '\n';
            out += readChildren(node);
          }
        }
      });
      return out;
    };
    const body = !editor ? '' : clean(config.key === 'douyin'
      ? [...editor.querySelectorAll('.ace-line')].map(e => e.textContent || '').join('\n')
      : readChildren(editor));
    const screen = document.body?.innerText || '';
    const video = document.querySelector('video');
    const videoURL = video?.currentSrc || video?.src || '';
    const upload = [...document.querySelectorAll('input[type=file]')].find(e => /video|mp4/i.test(e.accept));
    const uploadBusy = /上传过程中请不要|文件解析中|取消上传|\d+\s*%\s*上传中|正在上传|转码中|视频处理中/.test(screen);
    const uploadFailed = /视频上传失败|上传失败|上传异常|转码失败|解析失败/.test(screen);
    const login = /\/(?:login|passport)(?:[/?#]|$)/.test(location.pathname)
      || (!editor && !upload && /扫码登录|验证码登录|手机号登录|登录抖音|登录快手/.test(screen));
    const gateNodes = [...document.querySelectorAll('[role=dialog],[role=alert],.ant-modal-content,.semi-modal,.semi-toast-content,.ant-message-notice-content,.captcha_verify_container,[class*="captcha"]')]
      .filter(visible).map(e => e.innerText || '');
    const blocked = gateNodes.some(t => /安全验证|验证码|滑动验证|完成验证|实名认证|实名验证|绑定手机|版权|侵权|违规|禁止发布|无权发布|账号封禁|操作频繁/.test(t));
    const errorTexts = [...document.querySelectorAll('[role=alert],.semi-toast-content,.ant-message-notice-content,.ant-form-item-explain-error,[class*="upload-error"]')]
      .filter(visible).map(e => clean(e.innerText)).filter(t => /失败|错误|异常|不支持|不能为空|超过|超出|至少|请填写/.test(t));
    if (uploadFailed) errorTexts.push(config.name + '视频上传失败，已保留当前页面。');
    const coverNodes = [...document.querySelectorAll(config.selectors.coverImages)];
    const covers = coverNodes.map(e => stableURL(e.getAttribute('src') || e.style.backgroundImage || ''));
    const coverOpen = [...document.querySelectorAll(config.selectors.coverModal)].some(visible);
    const declarations = config.key === 'douyin'
      ? [...document.querySelectorAll('[class^="selectText-"]')].filter(visible).map(e => clean(e.innerText))
      : [...document.querySelectorAll('.ant-select-selection-item')].filter(visible).map(e => clean(e.innerText));
    const declaration = declarations.find(t => /AI生成|转载信息|素材来源于网络|个人观点|营销推广|虚构演绎|无需添加/.test(t)) || '';
    const checks = [...document.querySelectorAll('input[type=checkbox],input[type=radio]')].filter(e => visible(e.closest('label') || e))
      .map(e => [e.type, e.value, e.checked, clean(e.closest('label')?.innerText || '')]);
    const otherValues = [...document.querySelectorAll('input:not([type=file]):not([type=hidden]):not([type=checkbox]):not([type=radio]),textarea')]
      .filter(e => e !== title && !e.closest('[contenteditable]') && visible(e))
      .map(e => [e.getAttribute('placeholder') || e.getAttribute('aria-label') || '', e.value]);
    const selections = [...document.querySelectorAll(config.key === 'douyin' ? '.semi-select-selection' : '.ant-select-selection-item')]
      .filter(visible).map(e => clean(e.innerText));
    const submit = [...document.querySelectorAll(config.selectors.publishCandidates)]
      .filter(visible).find(e => clean(e.innerText) === '发布' && !e.closest('[role=dialog],.ant-modal-content'));
    const checkedLabel = label => [...document.querySelectorAll('input[type=radio],input[type=checkbox]')]
      .some(e => e.checked && clean((e.closest('label') || e.parentElement)?.innerText) === label);
    const settingsSafe = checkedLabel(config.key === 'douyin' ? '公开' : '所有人可见') && checkedLabel('立即发布');
    const submitEnabled = !!submit && !submit.disabled && submit.getAttribute('aria-disabled') !== 'true'
      && !/disabled|loading/i.test(submit.className || '') && getComputedStyle(submit).pointerEvents !== 'none';
    const hasSavedDraft = /还有上次未发布的视频|继续编辑上次|发现未发布的草稿|恢复草稿/.test(screen);
    const mediaReady = !!(videoURL && video?.readyState >= 2 && !uploadBusy && !uploadFailed);
    const receipt = window.__xpicksShortvideoReceipt;
    return {shortvideoState, url: location.href, isCreator: location.hostname === config.host, login, blocked,
      token: document.documentElement.getAttribute('data-xpicks-' + config.key + '-token') || '',
      title: clean(title?.value), text: body, hasEditor: !!editor, hasTitle: !!title,
      mediaPresent: !!(videoURL || uploadBusy || uploadFailed), mediaReady, uploadBusy, uploadFailed,
      mediaSignature: stableURL(videoURL), coverSignature: JSON.stringify(covers),
      settingsSignature: JSON.stringify([declaration, checks, otherValues, selections]),
      declaration, coverOpen, hasSavedDraft, submitEnabled, settingsSafe, errors: errorTexts, uploadAvailable: !!upload,
      receipt: receipt && receipt.platform === config.key ? {key: receipt.key, success: receipt.success,
        observed_at: receipt.observed_at, url: receipt.url || ''} : null};
  }, config);
}

export async function checkpoint(ctx, config, state) {
  const record = ctx.draft[config.key];
  if (state && record) {
    record.last_title = state.title;
    record.last_text = state.text;
    record.media_signature = state.mediaSignature;
    record.cover_signature = state.coverSignature;
    record.settings_signature = state.settingsSignature;
  }
  if (await ctx.saveDraft() === false) throw new Error('草稿状态未能保存，已停止操作。');
}

export function unchanged(state, draft, config, strict = true) {
  const x = draft[config.key];
  return !!x && !!draft.token && state.token === draft.token
    && state.title === (x.last_title ?? '') && state.text === (x.last_text ?? '')
    && (!strict || state.mediaSignature === (x.media_signature ?? '')
      && state.coverSignature === (x.cover_signature ?? '')
      && state.settingsSignature === (x.settings_signature ?? ''));
}

function stableSettings(value) {
  try {
    const [declaration, checks, values, selections] = JSON.parse(value);
    return JSON.stringify([checks.filter(row => !['快手平台','其他平台'].includes(row[3])),
      values.filter(row => row[0] !== '请选择日期' && (row[0] || row[1])),
      selections.filter(text => !/^(?:内容由AI生成|内容为AI生成|内容为转载信息|素材来源于网络)$/.test(text))]);
  } catch { return value; }
}
function unchangedFields(state, draft, config, allowed = []) {
  const x = draft[config.key];
  if (!x || state.token !== draft.token) return false;
  return [['title','last_title'],['text','last_text'],['mediaSignature','media_signature'],
    ['coverSignature','cover_signature'],['settingsSignature','settings_signature']]
    .every(([field, saved]) => allowed.includes(field) || state[field] === x[saved]);
}
function sameSnapshot(a, b) {
  return ['token','title','text','mediaSignature','coverSignature','settingsSignature','mediaReady','submitEnabled','settingsSafe']
    .every(key => a[key] === b[key]);
}

export async function markExact(page, selector, label, marker) {
  await page.waitForFunction(({selector,label}) => [...document.querySelectorAll(selector)]
    .some(e => e.checkVisibility({checkOpacity:true,checkVisibilityCSS:true}) && e.innerText.trim()===label),
    {selector,label},{timeout:8000});
  const found = await page.evaluate(({selector, label, marker}) => {
    for (const e of document.querySelectorAll('[' + marker + ']')) e.removeAttribute(marker);
    const matches = [...document.querySelectorAll(selector)].filter(e =>
      e.checkVisibility({checkOpacity: true, checkVisibilityCSS: true}) && e.innerText.trim() === label);
    const nodes = matches.filter(e => !matches.some(child => child !== e && e.contains(child)));
    if (nodes.length !== 1) return false;
    nodes[0].setAttribute(marker, 'true'); return true;
  }, {selector, label, marker});
  if (!found) throw new Error('未找到唯一的「' + label + '」入口，请查看当前草稿。');
  return '[' + marker + '="true"]';
}

async function waitForMedia(page, config) {
  // A slow upload is never restarted in the same or a later attempt.
  const end = Date.now() + 180000;
  do {
    const state = await inspectVideo(page, config);
    if (state.login || state.blocked || state.errors.length || state.mediaReady) return state;
    await page.waitForFunction(() => {
      const v = document.querySelector('video'), text = document.body.innerText;
      return /上传失败|上传异常|安全验证|验证码/.test(text)
        || !!((v?.currentSrc || v?.src) && v.readyState >= 2 && !/上传过程中请不要|文件解析中|取消上传|\d+\s*%\s*上传中|转码中/.test(text));
    }, undefined, {timeout: Math.min(30000, Math.max(1000, end - Date.now()))}).catch(() => {});
  } while (Date.now() < end);
  return inspectVideo(page, config);
}

function blockedResult(state, config) {
  if (state.login) return result('login', '请先在' + config.name + '创作中心登录。');
  if (state.blocked) return result('user_editing', config.name + '需要先处理当前页面的验证或发布限制，草稿已保留。');
  return null;
}

function safeReceiptURL(value, config) {
  try { const u = new URL(value); return u.protocol === 'https:' && !u.username && !u.password && !u.port && (u.hostname === config.host || config.resultHosts.includes(u.hostname)) ? u.href : ''; }
  catch { return ''; }
}

async function armReceipt(page, config, key) {
  return page.evaluate(({config, key}) => {
    const old = window.__xpicksShortvideoReceipt;
    old?.observer?.disconnect();
    const visible = e => e.checkVisibility({checkOpacity: true, checkVisibilityCSS: true});
    const clean = e => e.innerText?.trim() || '';
    const selectors = '[role=status],[role=alert],.semi-toast-content,.ant-message-notice-content,[class*="success"]';
    const candidates = () => [...document.querySelectorAll(selectors)].filter(e => visible(e)
      && !e.closest('[contenteditable]') && /^(?:作品|视频)?发布成功[！!。\s]*$/.test(clean(e)));
    // Ignore all pre-existing success labels, including labels that survive a later mutation.
    const stale = new WeakSet(candidates());
    const record = {platform: config.key, key, success: false, observed_at: 0, url: '', observer: null};
    record.observer = new MutationObserver(() => {
      const fresh = candidates().find(e => !stale.has(e));
      if (!fresh || record.success) return;
      record.success = true; record.observed_at = Date.now();
      const receiptContainer = fresh.closest('[role=status],[role=alert],.semi-toast,.ant-message-notice') || fresh;
      const links = [...receiptContainer.querySelectorAll('a[href]')].filter(e => !e.closest('[contenteditable]'));
      record.url = links.find(e => {
        try { const u = new URL(e.href); return config.resultHosts.includes(u.hostname) && config.resultPathPrefixes.some(p => u.pathname.startsWith(p)); }
        catch { return false; }
      })?.href || config.reviewUrl;
    });
    record.observer.observe(document.body, {subtree: true, childList: true, characterData: true});
    window.__xpicksShortvideoReceipt = record;
    return true;
  }, {config, key});
}

async function confirmSubmission(ctx, config) {
  const uncertain = () => result('uncertain', config.name + '已尝试提交，请在作品管理确认结果，避免重复发布。', config.reviewUrl);
  let state;
  try { state = await inspectVideo(ctx.page, config); } catch { return uncertain(); }
  const receipt = state.receipt;
  if (!state.isCreator || !receipt?.success || receipt.key !== ctx.draft.submission_receipt_key
    || receipt.observed_at < Date.parse(ctx.draft.submission_started_at || '')) return uncertain();
  ctx.draft.published = true; ctx.draft.ready = false;
  ctx.draft.url = safeReceiptURL(receipt.url, config) || config.reviewUrl;
  try { await checkpoint(ctx, config); } catch { return uncertain(); }
  return result('published', null, ctx.draft.url);
}


export async function nativeFingerprint(page, config) {
  return page.evaluate(async config => {
    const shortvideoFingerprint = true;
    const source = document.querySelector('video');
    const urls = [source?.currentSrc || source?.src || '',
      ...[...document.querySelectorAll(config.selectors.coverImages)].map(e => e.currentSrc || e.src || '')];
    if (!urls[0] || urls.some(u => !/^(https:|blob:)/.test(u))) return {available: false};
    // Douyin exposes an immutable storage object in the native CDN path. The
    // preceding two video path segments and query are expiring delivery signatures.
    // Keep the full storage object path plus the exact observed CDN host.
    if (config.key === 'douyin') {
      const identities = urls.map((value,index) => {
        try {
          const u=new URL(value);
          if(u.protocol!=='https:' || u.username || u.password || u.port) return null;
          if(index===0 && u.hostname==='video-cn.douyin.com') {
            const match=u.pathname.match(/^\/[a-f0-9]{32}\/[a-f0-9]{8}\/(tos-cn-v-[A-Za-z0-9-]+\/[A-Za-z0-9_-]{16,})$/);
            if(match)return {host:u.hostname,path:'/'+match[1]};
          }
          if(index>0 && /^p[0-9]+-creator-media-private\.douyin\.com$/.test(u.hostname)
            && /^\/tos-cn-i-[A-Za-z0-9-]+\/[a-f0-9]{32}~[^/]+\.(?:jpe?g|png|webp)$/.test(u.pathname)) {
            return {host:u.hostname,path:u.pathname};
          }
        } catch {}
        return null;
      });
      if(identities.length===3 && identities.every(Boolean)) {
        return {available:true,method:'native_objects',platform:config.key,media:identities[0],covers:identities.slice(1)};
      }
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);
    const fingerprint = async url => {
      const response = await fetch(url, {signal: controller.signal, credentials: 'same-origin'});
      if (!response.ok) throw new Error('unreadable');
      const max = 64 * 1024 ** 2;
      if (Number(response.headers.get('content-length') || 0) > max) throw new Error('too large');
      const reader = response.body?.getReader();
      if (!reader) throw new Error('unreadable');
      let length = 0; const chunks = [];
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        length += chunk.value.byteLength;
        if (length > max) { await reader.cancel(); throw new Error('too large'); }
        chunks.push(chunk.value);
      }
      if (!length) throw new Error('empty');
      const bytes = new Uint8Array(length); let offset = 0;
      for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
      const hash = await crypto.subtle.digest('SHA-256', bytes);
      return {sha256: [...new Uint8Array(hash)].map(n => n.toString(16).padStart(2, '0')).join(''), size: length};
    };
    try {
      const media = await fingerprint(urls[0]);
      const covers = [];
      for (const url of urls.slice(1)) covers.push(await fingerprint(url));
      return {available: true, method:'sha256', platform:config.key, media, covers, width: source.videoWidth, height: source.videoHeight, duration: source.duration};
    } catch { return {available: false}; }
    finally { clearTimeout(timer); controller.abort(); }
  }, config);
}

function onlyKuaishouDateReset(current, previous, config) {
  if (config.key !== 'kuaishou') return false;
  try {
    const after=JSON.parse(current), before=JSON.parse(previous);
    const a=after[2].filter(row=>row[0]==='请选择日期'), b=before[2].filter(row=>row[0]==='请选择日期');
    const today=new Date().toLocaleDateString('sv-SE',{timeZone:'Asia/Shanghai'});
    if(a.length!==1||b.length!==1||b[0][1]!==''||a[0][1]!==today) return false;
    a[0][1]='';return JSON.stringify(after)===JSON.stringify(before);
  } catch {return false;}
}

async function restoreOwnedDraft(input, ctx, config, state) {
  const previous = ctx.resumeDraft || ctx.draft.resumeDraft;
  const saved = previous?.[config.key];
  if (!previous?.ready || !saved || saved.request_hash !== input.request_hash || !saved.resume_fingerprint?.available
    || previous.submission_started || previous.published || state.token) return changed(config.name);
  if (state.hasSavedDraft && !state.hasEditor) {
    await ctx.page.click(await markExact(ctx.page, 'button,div,span,a', '继续编辑', 'data-xpicks-resume-draft'));
    await ctx.page.waitForFunction(selector => !!document.querySelector(selector), config.selectors.editor, {timeout: 25000});
    state = await waitForMedia(ctx.page, config);
  }
  const gate = blockedResult(state, config); if (gate) return gate;
  const dateReset=onlyKuaishouDateReset(state.settingsSignature,saved.settings_signature,config);
  if (!state.hasEditor || !state.mediaReady || state.coverOpen || state.errors.length
    || !state.settingsSafe || !state.submitEnabled || state.title !== saved.last_title || state.text !== saved.last_text
    || state.settingsSignature !== saved.settings_signature && !dateReset) return changed(config.name);
  const fingerprint = await nativeFingerprint(ctx.page, config);
  if (!fingerprint.available || JSON.stringify(fingerprint) !== JSON.stringify(saved.resume_fingerprint)
    || !sameSnapshot(state, await inspectVideo(ctx.page, config))) return changed(config.name);
  if(dateReset) return result('user_editing','快手为旧草稿补入了发生日期，请清空未知日期后回工具重试；草稿已保留。');
  // We only adopt the exact known native draft. No text, file or settings mutation is used to make it match.
  ctx.draft.token ||= crypto.randomBytes(16).toString('hex');
  ctx.draft[config.key] = structuredClone(saved);
  ctx.draft.ready = true;
  await ctx.page.evaluate(({token,key}) => document.documentElement.setAttribute('data-xpicks-' + key + '-token', token),
    {token: ctx.draft.token, key: config.key});
  delete ctx.draft.resumeDraft;
  await checkpoint(ctx, config, state);
  return result('ready');
}

export function videoAdapter(config, operations = {}) {
  const prepare = async (data, ctx) => {
    const {page, draft, saveDraft} = ctx;
    if (!page || !draft || typeof saveDraft !== 'function') throw new Error(config.name + '适配器缺少草稿上下文。');
    if (draft.published) return result('published', null, draft.url);
    if (draft.submission_started) return confirmSubmission(ctx, config);
    try {
      const input = validateVideoInput(data, config);
      let state = await inspectVideo(page, config);
      if (state.url === 'about:blank') {
        await page.goto(config.entryUrl);
        await page.waitForFunction(() => document.querySelector('input[type=file]')
          || /扫码登录|验证码登录|手机号登录/.test(document.body.innerText), undefined, {timeout: 25000}).catch(() => {});
        state = await inspectVideo(page, config);
      }
      const gate = blockedResult(state, config); if (gate) return gate;
      if (!state.isCreator || !config.editPaths.some(p => new URL(state.url).pathname === p)) return changed(config.name);
      const x = draft[config.key];
      if (!x && (ctx.resumeDraft || draft.resumeDraft) && (state.hasSavedDraft || state.hasEditor)) {
        return await restoreOwnedDraft(input, ctx, config, state);
      }
      if (x && (x.request_hash !== input.request_hash || !unchanged(state, draft, config, !!x.media_ready))) return changed(config.name);
      if (!x) {
        if (state.token || state.title || state.text || state.mediaPresent || state.hasEditor || state.coverOpen || state.hasSavedDraft) return changed(config.name);
        if (!state.uploadAvailable) return result('error', '未找到' + config.name + '视频上传入口。');
        draft.token ||= crypto.randomBytes(16).toString('hex');
        draft[config.key] = {request_hash: input.request_hash, last_title: '', last_text: '', tags_done: 0};
        draft.ready = false;
        await page.evaluate(({token, key}) => document.documentElement.setAttribute('data-xpicks-' + key + '-token', token),
          {token: draft.token, key: config.key});
        await checkpoint(ctx, config, state);
      }
      const record = draft[config.key];
      if (draft.ready) {
        if (state.mediaReady && state.submitEnabled && !state.coverOpen && !state.errors.length) {
          if (!record.resume_fingerprint) {record.resume_fingerprint = await nativeFingerprint(page, config); await checkpoint(ctx,config);}
          return result('ready');
        }
        return result('error',state.errors[0] || config.name + '素材仍在处理，请稍后继续。');
      }
      if (record.operation_pending) return changed(config.name);
      if (record.upload_started && state.uploadFailed) return result('error', config.name + '视频上传失败，请查看草稿；未重复上传。');
      if (!record.upload_started) {
        record.upload_started = true; await checkpoint(ctx, config);
        await page.setInputFiles(config.selectors.upload, [input.media_file]);
      }
      state = await waitForMedia(page, config);
      const mediaGate = blockedResult(state, config); if (mediaGate) return mediaGate;
      if (!unchanged(state, draft, config, false)) return changed(config.name);
      if (state.errors.length) return result('error', state.errors[0]);
      if (!state.mediaReady) return result('error', config.name + '素材还在上传或处理，已保留进度，请稍后继续。');
      record.media_ready = true; await checkpoint(ctx, config, state);
      if (config.selectors.title && !record.title_done) {
        if (!unchanged(await inspectVideo(page, config), draft, config)) return changed(config.name);
        record.operation_pending = 'title'; await checkpoint(ctx, config);
        await page.fill(config.selectors.title, input.title);
        state = await inspectVideo(page, config);
        if (state.title !== input.title || !unchangedFields(state, draft, config, ['title'])) return changed(config.name);
        record.title_done = true; record.operation_pending = ''; await checkpoint(ctx, config, state);
      }
      if (!record.body_done) {
        if (!unchanged(await inspectVideo(page, config), draft, config)) return changed(config.name);
        record.operation_pending = 'body'; await checkpoint(ctx, config);
        await page.focus(config.selectors.editor);
        await page.keyboard.paste({text: input.text});
        state = await inspectVideo(page, config);
        if (state.text !== input.text || !unchangedFields(state, draft, config, ['text'])) return changed(config.name);
        record.body_done = true; record.operation_pending = ''; await checkpoint(ctx, config, state);
      }
      for (let i = record.tags_done || 0; i < input.tags.length; i++) {
        if (!unchanged(await inspectVideo(page, config), draft, config)) return changed(config.name);
        record.operation_pending = 'tag'; await checkpoint(ctx, config);
        await page.focus(config.selectors.editor);
        await page.keyboard.press('ControlOrMeta+End');
        if (i === 0) { await page.keyboard.press('Enter'); await page.keyboard.press('Enter'); }
        await page.keyboard.type('#' + input.tags[i]);
        await page.keyboard.press('Space');
        await page.keyboard.press('Escape');
        state = await inspectVideo(page, config);
        if (!state.text.startsWith(record.last_text) || state.text.slice(record.last_text.length).trim() !== '#' + input.tags[i]
          || !unchangedFields(state, draft, config, ['text'])) return changed(config.name);
        record.tags_done = i + 1; record.operation_pending = ''; await checkpoint(ctx, config, state);
      }
      for (const [key, operation] of [['cover', operations.cover], ['declaration', operations.declaration]]) {
        if (!operation || record[key + '_done']) continue;
        if (!unchanged(await inspectVideo(page, config), draft, config)) return changed(config.name);
        record.operation_pending = key; await checkpoint(ctx, config);
        await operation(input, ctx, config);
        state = await inspectVideo(page, config);
        const allowed = key === 'cover' ? ['coverSignature'] : ['settingsSignature'];
        if (!unchangedFields(state, draft, config, allowed)
          || key === 'declaration' && stableSettings(state.settingsSignature) !== stableSettings(record.settings_signature)) return changed(config.name);
        record[key + '_done'] = true; record.operation_pending = ''; await checkpoint(ctx, config, state);
      }
      state = await inspectVideo(page, config);
      if (!unchanged(state, draft, config)) return changed(config.name);
      if (state.errors.length) return result('error', state.errors[0]);
      if (!state.mediaReady || !state.submitEnabled || state.coverOpen) return result('error', config.name + '素材或封面尚未处理完成，请稍后继续。');
      if (!state.settingsSafe) return result('user_editing', config.name + '当前不是公开立即发布，请核对原生发布设置；草稿已保留。');
      record.resume_fingerprint = await nativeFingerprint(page, config);
      if (!sameSnapshot(state,await inspectVideo(page,config))) return changed(config.name);
      delete draft.resumeDraft;
      draft.ready = true; record.ready_at = new Date().toISOString(); await checkpoint(ctx, config, state);
      return result('ready');
    } catch (error) { return result(needsHuman(error) || draft[config.key]?.operation_pending ? 'user_editing' : 'error', error?.message || config.name + '准备失败，当前草稿已保留。'); }
  };
  const publish = async (data, ctx) => {
    const {page, draft} = ctx;
    if (data?.confirm_publish !== true) return result('error', '请在选题工具中确认发布。');
    if (draft.published) return result('published', null, draft.url);
    if (draft.submission_started) return confirmSubmission(ctx, config);
    try {
      const input = validateVideoInput(data, config), state = await inspectVideo(page, config);
      const gate = blockedResult(state, config); if (gate) return gate;
      if (!draft.ready || !draft[config.key] || draft[config.key].request_hash !== input.request_hash) return result('error', '请先准备' + config.name + '草稿。');
      if (!state.isCreator || !unchanged(state, draft, config)) return changed(config.name);
      if (state.errors.length) return result('error', state.errors[0]);
      if (!state.settingsSafe) return result('user_editing', config.name + '当前不是公开立即发布，请核对原生发布设置。');
      if (!state.mediaReady || state.uploadBusy || state.coverOpen || !state.submitEnabled || draft[config.key].operation_pending) {
        return result('error', config.name + '草稿尚未准备完成，暂未提交。');
      }
      const target = await markExact(page, config.selectors.publishCandidates, '发布', 'data-xpicks-final-submit');
      const receiptKey = crypto.randomBytes(16).toString('hex');
      if (!await armReceipt(page, config, receiptKey)) throw new Error('未能建立发布结果确认，暂未提交。');
      // This is the irrevocable boundary. Persist the lock BEFORE the only final click.
      draft.submission_started = true;
      draft.submission_started_at = new Date().toISOString();
      draft.submission_receipt_key = receiptKey;
      await checkpoint(ctx, config);
      // Recheck user edits after the durable write, which can take time.
      if (!unchanged(await inspectVideo(page, config), draft, config)) return result('uncertain', '草稿在提交前发生变化，已停止，请查看当前页面。', config.reviewUrl);
      await page.click(target);
      await page.waitForFunction(key => window.__xpicksShortvideoReceipt?.key === key
        && window.__xpicksShortvideoReceipt.success, receiptKey, {timeout: 30000}).catch(() => {});
      return confirmSubmission(ctx, config);
    } catch (error) {
      return draft.submission_started
        ? result('uncertain', config.name + '提交结果未确认，请在作品管理检查，避免重复发布。', config.reviewUrl)
        : result(needsHuman(error) ? 'user_editing' : 'error', error?.message || config.name + '未能提交，草稿已保留。');
    }
  };
  return {prepare, publish};
}
