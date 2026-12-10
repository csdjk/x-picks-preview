// Shared safety and rendered-DOM helpers for Douyin / Kuaishou.
// Observed in the native creator UIs on 2026-12-10. No private APIs or framework stores.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const cleanText = value => String(value ?? '').replace(/\r\n?/g, '\n')
  .replace(/\u200b/g, '').replace(/\u00a0/g, ' ').replace(/[ \t]+\n/g, '\n').trim();
const digest = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
const completedPasteWarning = error => String(error?.message || '').trim()
  === 'The paste completed, but ego-browser could not restore the clipboard. Do not retry the paste.';
const needsHuman = error => /permission|权限|通知|选择设备|chooser|captcha|verification|验证码|安全验证|实名认证|已有其他作者声明|EGO_.*(?:CONTROL|USER|INACTIVE)|user control|inactive|unassigned/i.test(String(error?.message || error || ''));
// Keep the runner informed even when a submit lock requires an uncertain result.
const workspaceInterrupted = error => /通知权限|浏览器权限|permission.?prompt|browser.{0,30}permission|EGO_.*(?:CONTROL|USER|INACTIVE)|user.?control|control.{0,20}(?:user|lost)|控制权|手动接管|space.*(?:inactive|unassigned)/i.test(String(error?.message || error || ''));
const interruption = error => workspaceInterrupted(error) ? {workspace_blocked:true,control_required:true} : {};
const ordinaryTimeout = error => { if (workspaceInterrupted(error)) throw error; };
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
export async function shortvideoDOM(config) {
    const shortvideoState = true;
    const visible = e => !!e && e.getAttribute('aria-hidden') !== 'true'
      && e.checkVisibility({checkOpacity: true, checkVisibilityCSS: true});
    const clean = v => String(v ?? '').replace(/\r\n?/g, '\n').replace(/\u200b/g, '')
      .replace(/\u00a0/g, ' ').replace(/[ \t]+\n/g, '\n').trim();
    const stableURL = async value => {
      if (!value) return '';
      if (value.startsWith('data:')) {
        const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
        return 'data:sha256:' + [...new Uint8Array(hash)].map(n => n.toString(16).padStart(2, '0')).join('');
      }
      try { const u = new URL(value, location.href); return u.protocol === 'blob:' ? u.href : u.origin + u.pathname; }
      catch { return value || ''; }
    };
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
    const coverSources = coverNodes.map(e => e.getAttribute('src') || e.style.backgroundImage || '');
    const covers = await Promise.all(coverSources.map(stableURL));
    const initialMediaReady = coverNodes.length >= (config.key === 'douyin' ? 2 : 1)
      && coverNodes.every((e, i) => e.complete && e.naturalWidth > 0 && coverSources[i] && !coverSources[i].startsWith('data:'));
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
    const state = {shortvideoState, url: location.href, isCreator: location.hostname === config.host, login, blocked,
      token: document.documentElement.getAttribute('data-xpicks-' + config.key + '-token') || '',
      title: clean(title?.value), text: body, hasEditor: !!editor, hasTitle: !!title,
      mediaPresent: !!(videoURL || uploadBusy || uploadFailed), mediaReady, uploadBusy, uploadFailed,
      mediaSignature: await stableURL(videoURL), coverSignature: JSON.stringify(covers), initialMediaReady,
      settingsSignature: JSON.stringify([declaration, checks, otherValues, selections]),
      declaration, coverOpen, hasSavedDraft, submitEnabled, settingsSafe, errors: errorTexts, uploadAvailable: !!upload,
      receipt: receipt && receipt.platform === config.key ? {key: receipt.key, success: receipt.success,
        observed_at: receipt.observed_at, url: receipt.url || ''} : null};
    if (config.key === 'douyin' && config.successOnClick) {
      const dialogs = [...document.querySelectorAll('[role=dialog],.semi-modal')].filter(visible);
      const inner = dialogs.filter(e => !dialogs.some(child => child !== e && e.contains(child)));
      const dialog = inner.length === 1 ? inner[0] : null;
      const buttons = dialog ? [...dialog.querySelectorAll('button')].filter(e => visible(e) && !e.disabled
        && e.getAttribute('aria-disabled') !== 'true' && /^(确认|确定)发布$/.test(clean(e.innerText))) : [];
      const plain = dialog && !dialog.querySelector('input,textarea,a[href],[role=checkbox],[contenteditable=true]')
        && !/协议|同意|声明|权限|授权|验证|违规|版权|删除|覆盖|取消发布|风险|警告|付费|公开范围|无法发布/.test(dialog.innerText);
      state.submitConfirmation = !inner.length ? '' : plain && buttons.length === 1 ? clean(buttons[0].innerText) : 'blocked';
    }
    const waiting = config.waitFor;
    if (waiting) {
      if (login || blocked || errorTexts.length) return true;
      if (waiting.kind === 'field') return state[waiting.field] === waiting.expected;
      if (waiting.kind === 'tag') return state.text.startsWith(waiting.before)
        && state.text.slice(waiting.before.length).trim() === waiting.expected;
      if (waiting.kind === 'initialMedia') {
        if (!mediaReady || !initialMediaReady || coverOpen) { delete window.__xpicksMediaStability; return false; }
        const signature = JSON.stringify([config.key,state.token,state.mediaSignature,state.coverSignature,state.settingsSignature]);
        const previous = window.__xpicksMediaStability;
        if (!previous || previous.signature !== signature) {
          window.__xpicksMediaStability = {signature,since:Date.now()}; return false;
        }
        return Date.now() - previous.since >= 400;
      }
    }
    return state;
}
export const inspectVideo = (page, config) => page.evaluate(shortvideoDOM, config);

// Old workspaces stored data URLs as "nullimage/..." through URL.origin.
// Only an exact byte-equivalent signature is migrated; a new blob or image is
// never treated as equivalent to an old cover merely because it looks similar.
export function compactCoverSignature(value) {
  try {
    const parts = JSON.parse(value);
    if (!Array.isArray(parts) || parts.some(part => typeof part !== 'string')) return value;
    return JSON.stringify(parts.map(part => {
      const data = part.startsWith('nullimage/') ? 'data:' + part.slice(4) : part;
      return data.startsWith('data:image/') ? 'data:sha256:' + crypto.createHash('sha256').update(data).digest('hex') : part;
    }));
  } catch { return value; }
}
const sameCover = (a,b) => compactCoverSignature(a) === compactCoverSignature(b);
function comparableSettings(value) {
  try {
    const parts=JSON.parse(value);
    if(!Array.isArray(parts)||parts.length!==4||!parts.slice(1).every(Array.isArray))return value;
    const [declaration,checks,values,selections]=parts;
    const sorted=rows=>[...rows].sort((a,b)=>JSON.stringify(a).localeCompare(JSON.stringify(b)));
    return JSON.stringify([declaration,sorted(checks),
      sorted(values.filter(row=>!Array.isArray(row)||row.length!==2||row[0]||row[1])),
      sorted(selections)]);
  }catch{return value;}
}
const sameSettings=(a,b)=>comparableSettings(a)===comparableSettings(b);

export async function checkpoint(ctx, config, state) {
  const record = ctx.draft[config.key];
  if (state && record) {
    record.last_title = state.title;
    record.last_text = state.text;
    record.media_signature = state.mediaSignature;
    record.cover_signature = compactCoverSignature(state.coverSignature);
    record.settings_signature = state.settingsSignature;
  }
  if (await ctx.saveDraft() === false) throw new Error('草稿状态未能保存，已停止操作。');
}

export function unchanged(state, draft, config, strict = true) {
  const x = draft[config.key];
  return !!x && !!draft.token && state.token === draft.token
    && state.title === (x.last_title ?? '') && state.text === (x.last_text ?? '')
    && (!strict || state.mediaSignature === (x.media_signature ?? '')
      && sameCover(state.coverSignature, x.cover_signature ?? '')
      && sameSettings(state.settingsSignature,x.settings_signature ?? ''));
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
    .every(([field, saved]) => allowed.includes(field) || (field === 'coverSignature' ? sameCover(state[field], x[saved])
      : field === 'settingsSignature' ? sameSettings(state[field],x[saved]) : state[field] === x[saved]));
}
function sameSnapshot(a, b) {
  return ['token','title','text','mediaSignature','coverSignature','settingsSignature','mediaReady','submitEnabled','settingsSafe']
    .every(key => key === 'coverSignature' ? sameCover(a[key],b[key]) : key === 'settingsSignature' ? sameSettings(a[key],b[key]) : a[key] === b[key]);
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
    }, undefined, {timeout: Math.min(30000, Math.max(1000, end - Date.now()))}).catch(ordinaryTimeout);
  } while (Date.now() < end);
  return inspectVideo(page, config);
}

async function waitForNativeState(page, config, waiting, timeout = 10000) {
  let completed = true;
  try { await page.waitForFunction(shortvideoDOM, {...config,waitFor:waiting}, {timeout}); }
  catch (error) { if (workspaceInterrupted(error) || needsHuman(error)) throw error; completed = false; }
  const state = await inspectVideo(page, config);
  return waiting.kind === 'initialMedia' ? {...state,initialMediaStable:completed} : state;
}

async function settleOwnedMutation(ctx,config,state,allowed) {
  if(unchangedFields(state,ctx.draft,config,allowed))return state;
  // Do not retry input, change settings, or clear a draft. Re-read only a
  // bounded number of times while the same editor still belongs to us.
  if(state.token!==ctx.draft.token||blockedResult(state,config)||state.errors.length)return state;
  for(let i=0;i<3;i++) {
    const next=await inspectVideo(ctx.page,config);
    if(next.token!==ctx.draft.token||blockedResult(next,config)||next.errors.length)return next;
    state=next;
    if(unchangedFields(state,ctx.draft,config,allowed))break;
  }
  return state;
}

function clearPending(record) {
  record.operation_pending = '';
  delete record.operation_expected;
  delete record.operation_index;
}
async function beginPending(ctx, config, kind, expected, index) {
  const record = ctx.draft[config.key];
  record.operation_pending = kind;
  record.operation_expected = expected;
  if (index === undefined) delete record.operation_index; else record.operation_index = index;
  await checkpoint(ctx,config);
}
async function reconcilePending(input, ctx, config, state) {
  const record = ctx.draft[config.key], kind = record.operation_pending;
  if (!['title','body','tag'].includes(kind)) return false;
  const field = kind === 'title' ? 'title' : 'text';
  const index = record.tags_done || 0;
  const expected = kind === 'title' ? input.title : kind === 'body' ? input.text : input.tags[index] ? '#' + input.tags[index] : '';
  if (!expected || record.operation_expected !== undefined && record.operation_expected !== expected
      || kind === 'tag' && record.operation_index !== undefined && record.operation_index !== index
      || state.token !== ctx.draft.token || blockedResult(state,config)) return false;
  const waiting = kind === 'tag' ? {kind:'tag',before:record.last_text,expected}
    : {kind:'field',field,expected};
  state = await waitForNativeState(ctx.page,config,waiting);
  state = await settleOwnedMutation(ctx,config,state,[field]);
  const matches = kind === 'tag' ? state.text.startsWith(record.last_text)
    && state.text.slice(record.last_text.length).trim() === expected : state[field] === expected;
  if (blockedResult(state,config) || state.errors.length || !matches
      || !unchangedFields(state,ctx.draft,config,[field])) return false;
  // Claim only the exact completed, durably-intended mutation. Never replay it.
  if (kind === 'tag') record.tags_done = index + 1;
  else record[kind + '_done'] = true;
  clearPending(record);
  await checkpoint(ctx,config,state);
  return true;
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

// Douyin counts a dispatched final click as sent. Inspect only the current
// composer for an immediate refusal or one plain confirmation, never management.
async function finishDouyinClick(ctx, config, rollback) {
  const {page, draft} = ctx;
  const sameEditor = s => s.isCreator && s.hasEditor && s.token === draft.token;
  const confirmable = s => sameEditor(s) && unchanged(s, draft, config)
    && s.settingsSafe && s.mediaReady && !s.uploadBusy && !s.errors.length
    && !s.login && !s.blocked && /^(确认|确定)发布$/.test(s.submitConfirmation);
  let clickedAt, interrupted, link;
  for (let step = 0; step < 2; step++) {
    clickedAt = new Date().toISOString();
    let state;
    try {
      // Give an already-clicked confirmation time to animate away.
      await page.waitForFunction(first => !document.querySelector('[data-slate-editor="true"]')
        || [...document.querySelectorAll('[role=alert],.semi-toast-content,.captcha_verify_container'
          + (first ? ',[role=dialog],.semi-modal' : ''))]
          .some(e => e.checkVisibility({checkOpacity:true,checkVisibilityCSS:true})),
        step === 0, {timeout:550}).catch(ordinaryTimeout);
      state = await inspectVideo(page, config);
    } catch (error) {
      // Navigating away after a completed click is normal.
      interrupted = interruption(error);
      break;
    }
    if (state.receipt?.success && state.receipt.key === draft.submission_receipt_key
        && !state.errors.length && !state.blocked && !state.login) {
      link = safeReceiptURL(state.receipt.url, config);
      break;
    }
    if (!step && confirmable(state)) {
      const label = state.submitConfirmation;
      const button = await markExact(page, '[role=dialog] button,.semi-modal button', label, 'data-xpicks-confirm-submit');
      state = await inspectVideo(page, config);
      if (state.submitConfirmation === label && confirmable(state)) {
        await page.click(button);
        continue;
      }
    }
    const refusal = blockedResult(state, config) || (state.errors.length ? result('error', state.errors[0]) : null);
    if (!refusal && !state.submitConfirmation) break;
    if (sameEditor(state) && await rollback()) {
      return refusal || result('user_editing', '抖音还有待处理的发布提示，已保留草稿。');
    }
    return result('uncertain', '抖音发布遇到阻碍，已保留提交记录，避免重复提交。');
  }
  draft.submission_clicked_at = clickedAt;
  draft.published_at = clickedAt;
  draft.published = true;
  draft.ready = false;
  draft.url = link || config.reviewUrl;
  let message = '抖音已点击发布，按发布成功处理。';
  try { await checkpoint(ctx, config); }
  catch { message += '本机草稿标记未能保存，已保留提交锁。'; }
  return {...result('published', message, draft.url), ...interrupted};
}

// The native success toast often disappears as Kuaishou routes to its
// management page. Match this exact submission, never a tab heading or a
// similarly titled post. Kuaishou displays a local timestamp to the minute.
function kuaishouPostReceipt({token, caption, started, waitKey, clickedTarget=false}) {
  // Only the wait may end on a toast. confirmSubmission re-reads its key and timestamp.
  if (waitKey && window.__xpicksShortvideoReceipt?.key === waitKey
      && window.__xpicksShortvideoReceipt.success) return true;
  if (location.origin !== 'https://cp.kuaishou.com' || location.pathname !== '/article/manage/video'
    || (!clickedTarget && (new URLSearchParams(location.search).get('from') !== 'publish'
      || !token || document.documentElement.getAttribute('data-xpicks-kuaishou-token') !== token))
    || document.querySelector('#work-description-edit[contenteditable="true"]')
    || !Number.isFinite(started) || !caption?.trim()) return false;
  const normalize = value => String(value || '').normalize('NFKC').replace(/[\s\u200b]+/g, '');
  const visible = node => node?.checkVisibility({checkOpacity:true, checkVisibilityCSS:true});
  const matches = [...document.querySelectorAll('.video-item.video-item--published')].filter(row => {
    const field = key => row.querySelector('.video-item__detail__row__' + key);
    const title = field('title'), status = field('status'), date = field('date');
    if (![row,title,status,date].every(visible) || status.innerText.trim() !== '已发布'
        || normalize(title.innerText) !== normalize(caption)) return false;
    const displayed = date.innerText.trim();
    if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(displayed)) return false;
    const minute = Date.parse(displayed.replace(' ', 'T') + ':00');
    return minute >= Math.floor(started / 60000) * 60000 && minute <= started + 180000
      && minute <= Date.now() + 60000;
  });
  return matches.length === 1;
}

async function confirmSubmission(ctx, config) {
  const uncertain = error => ({...result('uncertain', config.name + '已尝试提交，请在作品管理确认结果，避免重复发布。', config.reviewUrl), ...interruption(error)});
  let state;
  try { state = await inspectVideo(ctx.page, config); } catch (error) { return uncertain(error); }
  const {draft} = ctx, receipt = state.receipt;
  const started = Date.parse(draft.submission_started_at || '');
  const fresh = state.isCreator && receipt?.success && receipt.key === draft.submission_receipt_key
    && receipt.observed_at >= started;
  if (!fresh) {
    const clicked=Date.parse(draft.submission_clicked_at||'');
    const clickedTarget=!!draft.target&&draft.submission_target===draft.target
      &&Number.isFinite(clicked)&&clicked>=started;
    if (config.key !== 'kuaishou' || !state.isCreator || state.hasEditor || state.login || state.blocked
        || !draft.submission_started
        || !draft.submission_receipt_key || !draft.token || (!clickedTarget && state.token !== draft.token)) return uncertain();
    try {
      if (!await ctx.page.evaluate(kuaishouPostReceipt, {token:draft.token,clickedTarget,
        caption:draft.kuaishou?.last_text, started:clickedTarget?clicked:started})) return uncertain();
    } catch (error) { return uncertain(error); }
  }
  draft.published = true; draft.ready = false;
  draft.url = fresh && safeReceiptURL(receipt.url, config) || config.reviewUrl;
  try { await checkpoint(ctx, config); } catch (error) { return uncertain(error); }
  return result('published', null, ctx.draft.url);
}


const PUBLIC_VIDEO_LIMIT = 64 * 1024 ** 2;
function publicKuaishouURL(value, base) {
  try {
    if (typeof value !== 'string' || value.length > 8192) return null;
    const url = new URL(value, base);
    return url.protocol === 'https:' && url.hostname === 'v1-cp.ssrcdn.com' && !url.username && !url.password
      && !url.port && !url.hash && /^\/ksc2\/[A-Za-z0-9_-]+\.mp4$/.test(url.pathname) ? url : null;
  } catch { return null; }
}

// This is a visible, public CDN video, not a creator API. Browser CORS can block
// reading the same public bytes. Node requests deliberately carry no credentials;
// every redirect must remain on the same observed host and narrow media path.
export async function fetchPublicKuaishouVideo(value, {fetchImpl = globalThis.fetch, timeoutMs = 40000} = {}) {
  let url = publicKuaishouURL(value);
  if (!url || typeof fetchImpl !== 'function') return null;
  const controller = new AbortController();
  let reader, response, timer;
  const budget = new Promise((_,reject) => {
    timer = setTimeout(() => { controller.abort(); reject(new Error('Public media read timed out')); },
      Math.min(40000,Math.max(1,Number(timeoutMs)||40000)));
  });
  try {
    for (let redirects = 0; redirects <= 3; redirects++) {
      response = await Promise.race([fetchImpl(url.href, {
        credentials:'omit',redirect:'manual',signal:controller.signal,
      }),budget]);
      if ([301,302,303,307,308].includes(response.status)) {
        response.body?.cancel?.().catch?.(()=>{});
        const target = publicKuaishouURL(response.headers.get('location'),url.href);
        if (!target || redirects === 3) return null;
        url = target; continue;
      }
      if (response.status !== 200) return null;
      const length = response.headers.get('content-length');
      if (length && (!/^\d+$/.test(length) || Number(length) > PUBLIC_VIDEO_LIMIT)) return null;
      const contentType = (response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
      if (contentType && !['video/mp4','application/octet-stream','binary/octet-stream'].includes(contentType)) return null;
      reader = response.body?.getReader();
      if (!reader) return null;
      const hash = crypto.createHash('sha256');let size = 0;
      for (;;) {
        const chunk = await Promise.race([reader.read(),budget]);
        if (chunk.done) break;
        if (!(chunk.value instanceof Uint8Array)) return null;
        size += chunk.value.byteLength;
        if (size > PUBLIC_VIDEO_LIMIT) return null;
        hash.update(chunk.value);
      }
      return size > 0 ? {sha256:hash.digest('hex'),size} : null;
    }
    return null;
  } catch { return null; }
  finally {
    clearTimeout(timer);controller.abort();
    try { reader?.cancel?.().catch?.(()=>{}); } catch {}
    try { if (!reader) response?.body?.cancel?.().catch?.(()=>{}); } catch {}
  }
}

export async function nativeFingerprint(page, config, options = {}) {
  const observed = await page.evaluate(async config => {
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
      // Keep cover reads in the native page: blob URLs belong to this document.
      const covers = [];
      for (const url of urls.slice(1)) covers.push(await fingerprint(url));
      let media;
      try { media = await fingerprint(urls[0]); }
      catch {
        if (config.key !== 'kuaishou' || !covers.length) return {available:false};
        return {available:false,public_video_fallback:{url:urls[0],covers,
          width:source.videoWidth,height:source.videoHeight,duration:source.duration}};
      }
      return {available: true, method:'sha256', platform:config.key, media, covers, width: source.videoWidth, height: source.videoHeight, duration: source.duration};
    } catch { return {available: false}; }
    finally { clearTimeout(timer); controller.abort(); }
  }, config);
  if (observed?.available) return observed;
  const fallback = observed?.public_video_fallback;
  if (config.key !== 'kuaishou' || !fallback || !publicKuaishouURL(fallback.url)
      || !Array.isArray(fallback.covers) || !fallback.covers.length
      || fallback.covers.some(part => !/^[a-f0-9]{64}$/.test(part?.sha256 || '') || !Number.isSafeInteger(part?.size)
        || part.size <= 0 || part.size > PUBLIC_VIDEO_LIMIT)
      || ![fallback.width,fallback.height,fallback.duration].every(value => Number.isFinite(value) && value > 0)) return {available:false};
  const media = await fetchPublicKuaishouVideo(fallback.url,options);
  // Never return or persist signed CDN URLs. The receipt is just byte identity.
  return media ? {available:true,method:'sha256',platform:config.key,media,covers:fallback.covers,
    width:fallback.width,height:fallback.height,duration:fallback.duration} : {available:false};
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

// Older Kuaishou jobs checkpointed a first-frame data URL before pasting the
// caption. A reopened platform draft has a new video URL and a recompressed
// cover. Never infer that this cover is approved just from the matching text.
export function isLegacyKuaishouBodyDraft(previous) {
  const saved=previous?.kuaishou;
  if (!saved || previous.ready !== false || previous.submission_started || previous.published
    || saved.upload_started !== true || saved.media_ready !== true || saved.operation_pending !== 'body'
    || saved.last_text !== '' || saved.last_title !== '' || saved.tags_done !== 0 || saved.body_done
    || saved.cover_done || saved.declaration_done || saved.operation_expected !== undefined
    || ![saved.request_hash,saved.settings_signature,saved.media_signature]
      .every(value=>typeof value === 'string' && value.trim())) return false;
  try {
    const covers=JSON.parse(saved.cover_signature);
    return Array.isArray(covers) && covers.length === 1 && typeof covers[0] === 'string'
      && covers[0].startsWith('nullimage/png;base64,') && covers[0].length > 21;
  } catch {return false;}
}

async function recoverLegacyKuaishouBody(input,ctx,config,state,data,previous) {
  const saved=previous.kuaishou;
  if (saved.request_hash !== input.request_hash || !input.cover_file || state.token
    || !state.isCreator || !config.editPaths.includes(new URL(state.url).pathname)) return changed(config.name);
  if (state.hasSavedDraft && !state.hasEditor) {
    await ctx.page.click(await markExact(ctx.page,'button,div,span,a','继续编辑','data-xpicks-resume-draft'));
    await ctx.page.waitForFunction(selector=>!!document.querySelector(selector),config.selectors.editor,{timeout:25000});
    state=await waitForMedia(ctx.page,config);
  }
  const gate=blockedResult(state,config); if (gate) return gate;
  const exact=state=>state.isCreator && config.editPaths.includes(new URL(state.url).pathname)
    && !state.token && state.hasEditor && state.mediaReady && !state.uploadBusy && !state.coverOpen
    && !state.login && !state.blocked && !state.errors.length && state.settingsSafe && state.submitEnabled
    && state.title === saved.last_title && state.text === input.text
    && state.settingsSignature === saved.settings_signature && !state.declaration;
  if (!exact(state)) return changed(config.name);
  const fingerprint=await nativeFingerprint(ctx.page,config);
  const sourceSize=fs.statSync(input.media_file).size;
  if (!fingerprint?.available || fingerprint.method !== 'sha256' || fingerprint.platform !== config.key
    || sourceSize > PUBLIC_VIDEO_LIMIT || fingerprint.media?.size !== sourceSize
    || fingerprint.media.sha256 !== crypto.createHash('sha256').update(fs.readFileSync(input.media_file)).digest('hex')
    || !Array.isArray(fingerprint.covers) || fingerprint.covers.length !== 1
    || !/^[0-9a-f]{64}$/.test(fingerprint.covers[0]?.sha256 || '')
    || !Number.isSafeInteger(fingerprint.covers[0].size) || fingerprint.covers[0].size <= 0) return changed(config.name);
  const fresh=await inspectVideo(ctx.page,config);
  if (!exact(fresh) || !sameSnapshot(state,fresh)) return changed(config.name);
  const reviewProof=digest([config.key,input.request_hash,fingerprint,state.text,state.settingsSignature]);
  if (data.confirm_publish !== true || data.resume_legacy_cover !== true
    || ctx.draft.legacy_cover_review !== reviewProof) {
    ctx.draft.legacy_cover_review=reviewProof;
    await checkpoint(ctx,config);
    const message='快手旧稿的视频和正文已核对，但平台重存后的封面无法与旧记录核对。'
      + (data.confirm_publish === true
        ? '确认使用本次选题封面、话题和作者声明，请单独点击快手「重试发布」。'
        : '原稿已保留，请在选题页选择发布后核对封面。');
    return {...result('user_editing',message),recovery:'kuaishou_legacy_cover'};
  }
  // This grant is issued only for a dedicated retry of this exact draft. All
  // reviewed bytes and fields must still match before changing any form value.
  ctx.draft.token ||= crypto.randomBytes(16).toString('hex');
  await ctx.page.evaluate(({token,key})=>document.documentElement.setAttribute('data-xpicks-'+key+'-token',token),
    {token:ctx.draft.token,key:config.key});
  const owned=await inspectVideo(ctx.page,config);
  if (owned.token !== ctx.draft.token || !exact({...owned,token:''})
    || !sameSnapshot(state,{...owned,token:''})) return changed(config.name);
  ctx.draft[config.key]={...saved,body_done:true};
  clearPending(ctx.draft[config.key]);
  delete ctx.draft.resumeDraft;
  delete ctx.draft.legacy_cover_review;
  await checkpoint(ctx,config,owned);
  return null; // Continue the normal cover, tag and declaration checks, never paste again.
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

function readyDraftResult(draft,config) {
  return draft[config.key]?.resume_fingerprint?.available ? result('ready')
    : {...result('ready',config.name+'草稿已准备，当前编辑页已保留，可继续发布。'),keep_draft_workspace:true};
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
          || /扫码登录|验证码登录|手机号登录/.test(document.body.innerText), undefined, {timeout: 25000}).catch(ordinaryTimeout);
        state = await inspectVideo(page, config);
      }
      const gate = blockedResult(state, config); if (gate) return gate;
      if (!state.isCreator || !config.editPaths.some(p => new URL(state.url).pathname === p)) return changed(config.name);
      let x = draft[config.key];
      if (!x && (ctx.resumeDraft || draft.resumeDraft) && (state.hasSavedDraft || state.hasEditor)) {
        const previous = ctx.resumeDraft || draft.resumeDraft;
        if (config.key !== 'kuaishou' || !isLegacyKuaishouBodyDraft(previous)) {
          return await restoreOwnedDraft(input, ctx, config, state);
        }
        const stopped = await recoverLegacyKuaishouBody(input,ctx,config,state,data,previous);
        if (stopped) return stopped;
        x = draft[config.key];
        state = await inspectVideo(page,config);
      }
      const changedUpload = async state => {
        const recovery = await operations.staleUpload?.(input,ctx,state);
        if (!recovery || !sameSnapshot(state,await inspectVideo(page,config))) return changed(config.name);
        return recovery;
      };
      if (x) {
        if (x.request_hash !== input.request_hash) return changed(config.name);
        if (x.operation_pending) {
          if (!await reconcilePending(input,ctx,config,state)) return changed(config.name);
          state = await inspectVideo(page,config);
        }
        if (!unchanged(state, draft, config, !!x.media_ready)) return await changedUpload(state);
      }
      if (!x) {
        const fresh = config.key === 'kuaishou' && (ctx.freshUpload || draft.freshUpload);
        if (operations.waitForFreshUpload && state.uploadAvailable && !state.token && !state.hasEditor && !state.coverOpen && !state.mediaPresent) {
          await operations.waitForFreshUpload(page);
          state = await inspectVideo(page,config);
          const gate = blockedResult(state,config); if (gate) return gate;
        }
        if (!state.isCreator || !config.editPaths.includes(new URL(state.url).pathname) || state.token || state.title
          || state.text || state.mediaPresent || state.hasEditor || state.coverOpen) return changed(config.name);
        if (state.hasSavedDraft && !await operations.inlineUploadAvailable?.(page)) {
          return config.key === 'kuaishou'
            ? result('user_editing','快手还有一份未发布的视频，无法确认属于本选题。请先在快手处理原稿，再重试本条。')
            : changed(config.name);
        }
        if (!state.uploadAvailable) return result('error', '未找到' + config.name + '视频上传入口。');
        draft.token ||= crypto.randomBytes(16).toString('hex');
        draft[config.key] = {request_hash: input.request_hash, last_title: '', last_text: '', tags_done: 0};
        if (fresh || state.hasSavedDraft) draft[config.key].verify_upload = true;
        draft.ready = false;
        await page.evaluate(({token, key}) => document.documentElement.setAttribute('data-xpicks-' + key + '-token', token),
          {token: draft.token, key: config.key});
        await checkpoint(ctx, config, state);
      }
      const record = draft[config.key];
      if (draft.ready) {
        if (state.mediaReady && state.submitEnabled && !state.coverOpen && !state.errors.length) {
          if (!record.resume_fingerprint?.available) {
            record.resume_fingerprint = await nativeFingerprint(page, config);
            if (!sameSnapshot(state,await inspectVideo(page,config))) return changed(config.name);
            await checkpoint(ctx,config);
          }
          return readyDraftResult(draft,config);
        }
        return result('error',state.errors[0] || config.name + '素材仍在处理，请稍后继续。');
      }
      if (record.operation_pending) return changed(config.name);
      if (record.upload_started && state.uploadFailed) return result('error', config.name + '视频上传失败，请查看草稿；未重复上传。');
      if (!record.upload_started) {
        record.upload_started = true; await checkpoint(ctx, config);
        if (operations.waitForFreshUpload) {
          // The platform can restore an older editor while the upload lock is being saved.
          const latest = await inspectVideo(page,config);
          const gate = blockedResult(latest,config);
          if (gate || !latest.isCreator || !config.editPaths.includes(new URL(latest.url).pathname)
              || !unchanged(latest,draft,config) || !latest.uploadAvailable || latest.hasEditor
              || latest.mediaPresent || latest.coverOpen || latest.errors.length
              || latest.hasSavedDraft && (!record.verify_upload || !await operations.inlineUploadAvailable(page))) {
            delete record.upload_started;
            await checkpoint(ctx,config);
            return gate || changed(config.name);
          }
        }
        await page.setInputFiles(config.selectors.upload, [input.media_file]);
      }
      state = await waitForMedia(page, config);
      const mediaGate = blockedResult(state, config); if (mediaGate) return mediaGate;
      if (!unchanged(state, draft, config, false)) return await changedUpload(state);
      if (state.errors.length) return result('error', state.errors[0]);
      if (!state.mediaReady) return result('error', config.name + '素材还在上传或处理，已保留进度，请稍后继续。');
      if (!record.media_ready) {
        state = await waitForNativeState(page,config,{kind:'initialMedia'},30000);
        const initialGate = blockedResult(state,config); if (initialGate) return initialGate;
        if (!unchanged(state,draft,config,false)) return await changedUpload(state);
        if (state.errors.length) return result('error',state.errors[0]);
        if (!state.mediaReady || !state.initialMediaReady || !state.initialMediaStable || state.coverOpen) return result('error',config.name + '视频或默认封面仍在初始化，已保留上传进度。');
        if (record.verify_upload) {
          if (!await operations.verifyFreshUpload?.(input,page)) {
            return result('user_editing','快手编辑页视频与本次素材未能匹配，已保留原稿，未提交。');
          }
          if (!sameSnapshot(state,await inspectVideo(page,config))) return changed(config.name);
        }
      } else if (!unchanged(state,draft,config)) return changed(config.name);
      record.media_ready = true; await checkpoint(ctx, config, state);
      // Finish the approved cover before text: native first-frame initialization
      // must not be confused with an edit made during a later paste.
      if (operations.cover && !record.cover_done) {
        if (!unchanged(await inspectVideo(page,config),draft,config)) return changed(config.name);
        record.operation_pending = 'cover'; await checkpoint(ctx,config);
        await operations.cover(input,ctx,config);
        state = await inspectVideo(page,config);
        if (!unchangedFields(state,draft,config,['coverSignature'])) return changed(config.name);
        record.cover_done = true; clearPending(record); await checkpoint(ctx,config,state);
      }
      if (config.selectors.title && !record.title_done) {
        if (!unchanged(await inspectVideo(page, config), draft, config)) return changed(config.name);
        await beginPending(ctx,config,'title',input.title);
        await page.fill(config.selectors.title, input.title);
        state = await waitForNativeState(page,config,{kind:'field',field:'title',expected:input.title});
        state = await settleOwnedMutation(ctx,config,state,['title']);
        if (state.title !== input.title || !unchangedFields(state, draft, config, ['title'])) {
          return result('user_editing',config.name+'标题填写结果尚未核实，已保留草稿及原操作记录，未重复填写。');
        }
        record.title_done = true; clearPending(record); await checkpoint(ctx, config, state);
      }
      if (!record.body_done) {
        if (!unchanged(await inspectVideo(page, config), draft, config)) return changed(config.name);
        await beginPending(ctx,config,'body',input.text);
        await page.focus(config.selectors.editor);
        try { await page.keyboard.paste({text: input.text}); }
        catch (error) {
          if (!completedPasteWarning(error)) throw error;
          // The browser explicitly reports that input succeeded. Never paste again:
          // read the intended result and all other owned fields before completing it.
          if (!await reconcilePending(input,ctx,config,await inspectVideo(page,config))) return changed(config.name);
        }
        state = await waitForNativeState(page,config,{kind:'field',field:'text',expected:input.text});
        state = await settleOwnedMutation(ctx,config,state,['text']);
        if (state.text !== input.text || !unchangedFields(state, draft, config, ['text'])) return changed(config.name);
        record.body_done = true; clearPending(record); await checkpoint(ctx, config, state);
      }
      for (let i = record.tags_done || 0; i < input.tags.length; i++) {
        if (!unchanged(await inspectVideo(page, config), draft, config)) return changed(config.name);
        await beginPending(ctx,config,'tag','#'+input.tags[i],i);
        await page.focus(config.selectors.editor);
        await page.keyboard.press('ControlOrMeta+End');
        if (i === 0) { await page.keyboard.press('Enter'); await page.keyboard.press('Enter'); }
        await page.keyboard.type('#' + input.tags[i]);
        await page.keyboard.press('Space');
        await page.keyboard.press('Escape');
        state = await waitForNativeState(page,config,{kind:'tag',before:record.last_text,expected:'#'+input.tags[i]});
        if (!state.text.startsWith(record.last_text) || state.text.slice(record.last_text.length).trim() !== '#' + input.tags[i]
          || !unchangedFields(state, draft, config, ['text'])) return changed(config.name);
        record.tags_done = i + 1; clearPending(record); await checkpoint(ctx, config, state);
      }
      for (const [key, operation] of [['declaration', operations.declaration]]) {
        if (!operation || record[key + '_done']) continue;
        if (!unchanged(await inspectVideo(page, config), draft, config)) return changed(config.name);
        record.operation_pending = key; await checkpoint(ctx, config);
        await operation(input, ctx, config);
        state = await inspectVideo(page, config);
        const allowed = key === 'cover' ? ['coverSignature'] : ['settingsSignature'];
        if (!unchangedFields(state, draft, config, allowed)
          || key === 'declaration' && stableSettings(state.settingsSignature) !== stableSettings(record.settings_signature)) return changed(config.name);
        record[key + '_done'] = true; clearPending(record); await checkpoint(ctx, config, state);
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
      return readyDraftResult(draft,config);
    } catch (error) { return {...result(workspaceInterrupted(error) || needsHuman(error) || draft[config.key]?.operation_pending ? 'user_editing' : 'error', error?.message || config.name + '准备失败，当前草稿已保留。'), ...interruption(error)}; }
  };
  const publish = async (data, ctx) => {
    const {page, draft} = ctx;
    if (data?.confirm_publish !== true) return result('error', '请在选题工具中确认发布。');
    if (draft.published) return result('published', null, draft.url);
    if (draft.submission_started) return confirmSubmission(ctx, config);
    let clickAttempted = false;
    const previousLock = Object.fromEntries(['submission_started','submission_started_at','submission_receipt_key']
      .filter(key => Object.hasOwn(draft,key)).map(key => [key,draft[key]]));
    const rollbackLock = async () => {
      if (!draft.submission_started) return true;
      const activeLock = Object.fromEntries(['submission_started','submission_started_at','submission_receipt_key']
        .filter(key => Object.hasOwn(draft,key)).map(key => [key,draft[key]]));
      for (const key of ['submission_started','submission_started_at','submission_receipt_key']) delete draft[key];
      Object.assign(draft,previousLock);
      try { await checkpoint(ctx,config); return true; }
      catch { Object.assign(draft,activeLock); return false; }
    };
    const releaseBeforeClick = () => !clickAttempted && rollbackLock();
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
      // Persist before final input. This invocation can undo its own lock only
      // while it can prove that page.click has not been entered.
      draft.submission_started = true;
      draft.submission_started_at = new Date().toISOString();
      draft.submission_receipt_key = receiptKey;
      await checkpoint(ctx, config);
      // Recheck all publish gates after the durable write, which can take time.
      const finalState = await inspectVideo(page,config);
      // The user may already have submitted the page while we were saving.
      if (finalState.receipt?.success && finalState.receipt.key === receiptKey) return confirmSubmission(ctx,config);
      const finalGate = blockedResult(finalState,config);
      const finalChanged = !finalState.isCreator || !unchanged(finalState,draft,config);
      const finalUnready = !finalState.settingsSafe || !finalState.mediaReady || finalState.uploadBusy
        || finalState.coverOpen || !finalState.submitEnabled || finalState.errors.length;
      if (finalGate || finalChanged || finalUnready) {
        if (!await releaseBeforeClick()) return result('uncertain',config.name + '未发出提交点击，但状态保存失败，请先核对当前页面。',config.reviewUrl);
        return finalGate || (finalChanged ? changed(config.name)
          : result('error',finalState.errors[0] || config.name + '提交前页面仍在处理，尚未点击发布，请稍后重试。'));
      }
      clickAttempted = true;
      await page.click(target);
      if (config.key === 'douyin' && config.successOnClick) return await finishDouyinClick(ctx, config, rollbackLock);
      if(config.key==='kuaishou'&&draft.target) {
        draft.submission_clicked_at=new Date().toISOString();
        draft.submission_target=draft.target;
        await checkpoint(ctx,config);
      }
      await page.waitForFunction(kuaishouPostReceipt, {waitKey:receiptKey,
        token:config.key === 'kuaishou' ? draft.token : '', caption:draft.kuaishou?.last_text,
        clickedTarget:!!draft.target&&draft.submission_target===draft.target,
        started:Date.parse(draft.submission_clicked_at||draft.submission_started_at)}, {timeout:30000}).catch(ordinaryTimeout);
      return confirmSubmission(ctx, config);
    } catch (error) {
      if (!clickAttempted && draft.submission_started) await releaseBeforeClick();
      return {...(draft.submission_started
        ? result('uncertain', config.name + '提交结果未确认，请在作品管理检查，避免重复发布。', config.reviewUrl)
        : result(workspaceInterrupted(error) || needsHuman(error) ? 'user_editing' : 'error', error?.message || config.name + '未能提交，草稿已保留。')),
        ...interruption(error)};
    }
  };
  return {prepare, publish};
}
