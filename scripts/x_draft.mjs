import { readFile, stat } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import {openTaskWorkspace, saveTaskWorkspace, saveSourceWorkspace, finishTaskWorkspace} from './task_space.mjs';

const editorSelector = '[role="dialog"] :is([contenteditable="true"], textarea)[data-testid="tweetTextarea_0"]';
const fileSelector = '[role="dialog"] input[type="file"][data-testid="fileInput"]';

function plainText(value) {
  return value.replace(/\r\n?/g, '\n').replace(/[\u200b\ufeff]/g, '').replace(/\u00a0/g, ' ');
}

async function readRequest(filename) {
  if (typeof filename !== 'string' || !path.isAbsolute(filename)) {
    throw new Error('缺少本机草稿请求。');
  }
  const data = JSON.parse((await readFile(filename, 'utf8')).replace(/^\uFEFF/, ''));
  if (typeof data.text !== 'string' || !data.text.trim() || (data.media_file != null && (typeof data.media_file !== 'string'
      || !path.isAbsolute(data.media_file) || !/^(image\/(jpeg|png|gif|webp)|video\/(mp4|quicktime))$/.test(data.mime)))
      || (data.media_file == null && data.mime != null)) {
    throw new Error('草稿正文或媒体格式不完整。');
  }
  if (!path.isAbsolute(data.workspace_file || '') || typeof data.draft_key !== 'string' || !data.draft_key) {
    throw new Error('缺少本机草稿工作区记录。');
  }
  if (data.media_file) {
    const file = await stat(data.media_file);
    if (!file.isFile() || !file.size) throw new Error('本机媒体文件为空。');
  }
  return data;
}

// Read only the newly opened modal. The home timeline can contain unrelated media and editors.
function composerState({ editorSelector, fileSelector, bindToken }) {
  if (location.origin !== 'https://x.com') return { available: false };
  const editors = [...document.querySelectorAll(editorSelector)].filter(el => el.getBoundingClientRect().width > 0);
  if (editors.length !== 1) return { available: false };
  const editor = editors[0];
  // Chromium's innerText adds a line for both a blank block and its placeholder <br>.
  // Read logical edit blocks, so soft wrapping and placeholder nodes do not change the draft.
  function readText(node) {
    if (node.tagName === 'TEXTAREA') return node.value;
    if (node.nodeType === 3) return node.nodeValue;
    if (node.nodeName === 'BR') return '\n';
    if (node.nodeName === 'IMG') return node.alt || '';
    const lines = [];
    let inline = '';
    for (const child of node.childNodes) {
      if (child.nodeName === 'DIV' || child.nodeName === 'P') {
        if (inline) lines.push(inline);
        inline = '';
        lines.push(readText(child));
      } else {
        inline += readText(child);
      }
    }
    if (!lines.length && inline === '\n' && (node === editor || node.matches?.('div,p,[data-block="true"]'))
        && node.querySelector('br')) return '';
    if (inline || !lines.length) lines.push(inline);
    return lines.join('\n');
  }
  const blocks = editor.querySelectorAll('[data-block="true"]');
  const text = blocks.length ? Array.from(blocks, readText).join('\n') : readText(editor);
  const dialog = editor.closest('[role="dialog"]');
  const visible = element => element && element.getBoundingClientRect().width > 0
    && element.getBoundingClientRect().height > 0 && getComputedStyle(element).visibility !== 'hidden';
  const media = [...dialog.querySelectorAll('[data-testid="attachments"],[data-testid="mediaAttachments"]')].filter(visible);
  const remove = [...dialog.querySelectorAll('[data-testid="removeMedia"],[aria-label*="Remove media" i],[aria-label*="移除媒体"],[aria-label*="移除照片或视频"]')].some(visible);
  const video = [...dialog.querySelectorAll('video')].some(visible);
  const image = media.some(root => [...root.querySelectorAll('img')].some(el => visible(el) && el.complete && el.naturalWidth > 0));
  const button = dialog.querySelector('[data-testid="tweetButton"]');
  const busy = media.some(root => [...root.querySelectorAll('[role="progressbar"],progress')].some(visible));
  const errors = [...document.querySelectorAll('[role="alert"]')].filter(visible).map(el => el.innerText).join(' ');
  const pendingFiles = dialog.querySelector(fileSelector)?.files?.length || 0;
  const anyMedia = media.length > 0 || remove || video || pendingFiles > 0;
  // A single X tab can post, dismiss and open another composer. Bind only the blank editor
  // we created. The DOM token disappears with that editor, even if the tab ID stays the same.
  if (bindToken && !editor.dataset.xPicksEditor && !text.replace(/[\u200b\ufeff]/g, '') && !anyMedia) {
    editor.dataset.xPicksEditor = bindToken;
  }
  const previews = [...dialog.querySelectorAll('video')].filter(visible).map(el => el.currentSrc || el.src)
    .concat(media.flatMap(root => [...root.querySelectorAll('img')].filter(visible).map(el => el.currentSrc || el.src)))
    .filter(Boolean).sort();
  const mediaSignature = previews.length ? JSON.stringify(previews) : null;
  return {
    available: true, token: editor.dataset.xPicksEditor, text, mediaSignature,
    inputs: dialog.querySelectorAll(fileSelector).length, anyMedia, video, image, remove, busy,
    canPost: Boolean(button && !button.disabled && button.getAttribute('aria-disabled') !== 'true'),
    rejected: /上传失败|无法上传|不支持.{0,12}(视频|图片)|媒体.{0,12}(错误|失败)|failed to upload|could not be uploaded|media.*(?:failed|error)/i.test(errors)
  };
}

const loginPage = /^https:\/\/x\.com\/(?:i\/flow\/login|login)(?:[/?#]|$)/;

export {openSourceWorkspace as openWorkspace} from './task_space.mjs';

export async function saveWorkspace(filename, state) {
  return state.kind === 'task' ? saveTaskWorkspace(filename, state) : saveSourceWorkspace(filename, state);
}

async function selectDraftPage(task, state, data) {
  const tabs = await task.tabs();
  const open = new Set(tabs.map(tab => tab.targetId));
  for (const [key, draft] of Object.entries(state.drafts)) {
    if (!open.has(draft.target) && !draft.submission_started && !draft.published) delete state.drafts[key];
  }
  const draft = state.drafts[data.draft_key];
  const tab = draft && tabs.find(item => item.targetId === draft.target
    && /^https:\/\/x\.com\//.test(item.url));
  if (tab) {
    const page = tab.label ? task.page(tab.label) : await task.adopt(tab.page);
    if (draft.submission_started || draft.published) return {page, draft, review: true};
    if (draft.awaitingLogin && loginPage.test(tab.url)) {
      return { page, draft, login: true };
    }
    const current = await page.evaluate(composerState, { editorSelector, fileSelector });
    // The writer owns the document after handoff, including any edits or removed attachments.
    if (draft.token && current.token === draft.token) return { page, current, draft };
  }
  const reserved = new Set(Object.values(state.drafts).map(draft => draft.target));
  const blank = tabs.find(tab => tab.label && tab.url === 'about:blank' && !reserved.has(tab.targetId) && tab.openedBy !== 'user' && tab.openedBy !== 'unknown');
  const page = blank ? task.page(blank.label) : await task.newPage();
  const target = (await task.tabs()).find(item => item.label === page.label)?.targetId;
  if (!target) throw new Error('没有找到新草稿标签页。');
  const review = Boolean(draft?.submission_started || draft?.published);
  state.drafts[data.draft_key] = review ? {...draft, target} : { target, token: randomUUID(), ready: false };
  await saveWorkspace(data.workspace_file, state);
  return { page, draft: state.drafts[data.draft_key], review };
}

export async function keepDrafts(task) {
  // Keeping the managed pages releases their labels. Earlier, unadopted kept tabs survive
  // alongside them, so a long-lived space does not exhaust Ego's managed page budget.
  const keep = (await task.pages()).map(page => page.label);
  if (keep.length) await task.finish({ keep });
  else await task.handOff();
}


function adapterData(data) {
  if (typeof data.text !== 'string' || !data.text.trim()) throw new Error('X 正文不能为空。');
  const hasMedia = typeof data.media_file === 'string' && Boolean(data.media_file);
  if (hasMedia && !/^(image\/(jpeg|png|gif|webp)|video\/(mp4|quicktime))$/.test(data.mime || '')) {
    throw new Error('X 媒体格式不完整。');
  }
  if (!hasMedia && data.mime) throw new Error('X 媒体文件缺失。');
  return hasMedia;
}

function readyMedia(data, current) {
  if (!data.media_file) return !current.anyMedia;
  return data.mime.startsWith('video/') ? current.video : current.image;
}

function sameMedia(data, current, draft) {
  return !data.media_file ? !current.anyMedia
    : Boolean(draft.media_signature && current.mediaSignature === draft.media_signature);
}

// Operate only on the page supplied by the shared publishing runner. It owns Space lifecycle.
export async function prepareX(data, { page, draft, saveDraft, legacyResume = false }) {
  let stage = '打开 X 编辑器';
  let uploading = false;
  const inspect = bindToken => page.evaluate(composerState, { editorSelector, fileSelector, bindToken });
  const expected = plainText(data.text || '');
  try {
    const hasMedia = adapterData(data);
    if (draft.published) return {state: 'published', url: draft.url};
    if (draft.submission_started) return {state: 'uncertain', message: 'X 已尝试发布，请先到平台核对结果。'};
    if (!draft.token) { draft.token = randomUUID(); await saveDraft(); }
    let current = await inspect();
    if (!current.available) {
      const url = await page.url();
      if (loginPage.test(url)) {
        draft.awaitingLogin = true; await saveDraft();
        return {state: 'login', message: '请在 Ego 中完成 X 登录后重试。'};
      }
      if (url !== 'about:blank' && !draft.awaitingLogin) {
        return {state: 'user_editing', message: 'X 页面已变化，请先检查已有草稿。'};
      }
      await page.goto('https://x.com/compose/post');
      try {
        await page.waitForSelector(editorSelector, {timeout: 25000});
      } catch (error) {
        if (loginPage.test(await page.url())) {
          draft.awaitingLogin = true; await saveDraft();
          return {state: 'login', message: '请在 Ego 中完成 X 登录后重试。'};
        }
        throw new Error('请在 Ego 中完成 X 登录或验证后重试。', {cause: error});
      }
      current = await inspect(draft.token);
    } else if (!draft.ready && !draft.text_written && !current.token && !plainText(current.text || '') && !current.anyMedia) {
      current = await inspect(draft.token);
    }
    const currentText = plainText(current.text || '');
    const writtenText = typeof draft.expected_text === 'string' ? draft.expected_text : expected;
    if (current.token !== draft.token || (currentText && currentText !== expected)
        || ((draft.ready || draft.text_written) && (currentText !== writtenText || expected !== writtenText))) {
      return {state: 'user_editing', message: 'X 草稿已被编辑，已保留你的内容。'};
    }
    // Empty text and removed attachments are edits too. Never restore them on a publish retry.
    if ((draft.ready || (draft.media_signature && !draft.upload_failed)) && !sameMedia(data, current, draft)) {
      return {state: 'user_editing', message: 'X 草稿中的附件已变化，请先检查已有草稿。'};
    }
    if (hasMedia && current.inputs !== 1) throw new Error('没有找到可唯一识别的 X 附件控件。');
    if (!plainText(current.text || '')) {
      stage = '填写正文';
      await page.focus(editorSelector);
      await page.keyboard.paste({text: data.text});
      current = await inspect();
    }
    if (current.token !== draft.token || plainText(current.text || '') !== expected) {
      return {state: 'user_editing', message: 'X 草稿已被编辑，已保留你的内容。'};
    }
    if (!draft.text_written || draft.expected_text !== expected) {
      draft.text_written = true;
      draft.expected_text = expected;
      await saveDraft();
    }
    if (current.rejected) {
      draft.upload_failed = true;
      await saveDraft();
      throw new Error('X 未接受这个媒体文件，请移除失败附件后重试。');
    }
    if (current.anyMedia && !sameMedia(data, current, draft) && !legacyResume) {
      return {state: 'user_editing', message: 'X 草稿中的附件已变化，请先检查已有草稿。'};
    }
    stage = '添加媒体';
    if (hasMedia && !current.anyMedia) {
      uploading = true;
      draft.upload_failed = false;
      await saveDraft();
      await page.setInputFiles(fileSelector, [data.media_file]);
    }
    const deadline = Date.now() + 140000;
    let firstReady = 0;
    while (Date.now() < deadline) {
      current = await inspect();
      if (current.token !== draft.token || plainText(current.text || '') !== expected) {
        return {state: 'user_editing', message: 'X 草稿已被编辑，已保留你的内容。'};
      }
      if (current.rejected) {
        draft.upload_failed = true;
        await saveDraft();
        throw new Error('X 未接受这个媒体文件，请移除失败附件后重试。');
      }
      if (readyMedia(data, current) && current.canPost && !current.busy) {
        if (!firstReady) firstReady = Date.now();
        if (!hasMedia || Date.now() - firstReady >= 1200) {
          if (hasMedia && !current.mediaSignature) throw new Error('无法核对 X 附件，请在已有草稿检查。');
          draft.ready = true;
          draft.awaitingLogin = false;
          draft.media_signature = hasMedia ? current.mediaSignature : null;
          await saveDraft();
          return {state: 'ready'};
        }
      } else firstReady = 0;
      await sleep(400);
    }
    throw new Error('X 尚未确认媒体预览已就绪，请在已有草稿中查看进度。');
  } catch (error) {
    // If upload selection itself timed out, retain a fingerprint only while this attempt owns it.
    // A later process must not assume an unbound attachment is still the requested one.
    if (uploading) {
      try {
        const current = await inspect();
        if (current.token === draft.token && plainText(current.text || '') === expected
            && readyMedia(data, current) && current.mediaSignature && !current.rejected) {
          draft.media_signature = current.mediaSignature;
          await saveDraft();
        }
      } catch {}
    }
    return {state: 'error', message: error instanceof Error && /[\u3400-\u9fff]/u.test(error.message)
      ? error.message : stage + '时遇到问题，请检查 Ego 中的草稿。'};
  }
}

function watchPostReceipt({key}) {
  const isVisible = element => element.getBoundingClientRect().width > 0 && element.getBoundingClientRect().height > 0;
  const success = text => /(?:your (?:post|tweet) (?:was|has been) sent|(?:你的|您的)?(?:帖子|推文)(?:已|已经)(?:发送|发布)|(?:帖子|推文)发布成功)/iu.test(text);
  const nodes = () => [...document.querySelectorAll('[role="alert"],[data-testid="toast"]')].filter(isVisible);
  const before = new Map(nodes().map(node => [node, node.innerText || '']));
  const state = {sent: false, url: null};
  const scan = () => {
    for (const node of nodes()) {
      const text = node.innerText || '';
      if (!success(text) || before.get(node) === text) continue;
      state.sent = true;
      const anchor = [...node.querySelectorAll('a[href]')].map(link => link.href)
        .find(href => /^https:\/\/x\.com\/[^/]+\/status\/\d+(?:[/?#]|$)/.test(href));
      if (anchor) state.url = anchor;
    }
  };
  const observer = new MutationObserver(scan);
  observer.observe(document.body, {childList: true, characterData: true, attributes: true, subtree: true});
  window.__xPicksPostReceipts ||= {};
  window.__xPicksPostReceipts[key] = {state, observer, scan};
}

function postReceipt({key, finish = false}) {
  const watch = window.__xPicksPostReceipts?.[key];
  if (!watch) return {sent: false};
  watch.scan();
  const result = {...watch.state};
  if (finish) {
    watch.observer.disconnect();
    delete window.__xPicksPostReceipts[key];
  }
  return result;
}

export async function publishX(data, {page, draft, saveDraft}) {
  if (draft.published) return {state: 'published', url: draft.url};
  if (draft.submission_started) return {state: 'uncertain', message: 'X 已尝试发布，请到平台核对，避免重复发布。'};
  if (data.confirm_publish !== true) return {state: 'error', message: '请从选题页明确点击发布。'};
  const receiptKey = randomUUID();
  let attempted = false;
  try {
    adapterData(data);
    const current = await page.evaluate(composerState, {editorSelector, fileSelector});
    if (!current.available || current.token !== draft.token || plainText(current.text || '') !== plainText(data.text)
        || !sameMedia(data, current, draft)) {
      return {state: 'user_editing', message: 'X 草稿或附件已变化，已保留你的编辑，请先核对。'};
    }
    if (!draft.ready || !current.canPost || current.busy || current.rejected || !readyMedia(data, current)) {
      return {state: 'error', message: 'X 草稿尚未完成准备，请先等待媒体处理完成。'};
    }
    await page.evaluate(watchPostReceipt, {key: receiptKey});
    // This durable marker precedes the only potentially committing operation.
    draft.submission_started = true;
    await saveDraft();
    attempted = true;
    await page.click('[role="dialog"] [data-testid="tweetButton"]');
    const deadline = Date.now() + 30000;
    while (Date.now() < deadline) {
      const receipt = await page.evaluate(postReceipt, {key: receiptKey});
      if (receipt.sent) {
        draft.published = true;
        draft.url = receipt.url || null;
        await saveDraft();
        return {state: 'published', url: draft.url};
      }
      await sleep(400);
    }
    return {state: 'uncertain', message: 'X 的发布结果尚未确认，请到平台核对后再处理。'};
  } catch (error) {
    if (attempted) return {state: 'uncertain', message: 'X 已尝试发布但回执中断，请先到平台核对结果。'};
    // If persistence failed, no click happened. Do not retain an in-memory started flag.
    draft.submission_started = false;
    return {state: 'error', message: error instanceof Error && /[\u3400-\u9fff]/u.test(error.message)
      ? error.message : 'X 发布前检查失败，尚未发送。'};
  } finally {
    try { await page.evaluate(postReceipt, {key: receiptKey, finish: true}); } catch {}
  }
}

export async function buildDraft(data) {
  const {task, state} = await openTaskWorkspace(data);
  let draftTarget;
  try {
    const selected = await selectDraftPage(task, state, data);
    const {page, draft} = selected;
    draftTarget = draft.target;
    if (data.activate !== false) await page.cdp('Page.bringToFront', {});
    if (selected.review) {
      if (await page.url() === 'about:blank') await page.goto(draft.url || 'https://x.com/home');
      await finishTaskWorkspace(task, state, {mode:'handoff', reason:'已打开平台，请先核对上次发布结果。'});
      return 'DRAFT_REOPENED';
    }
    if (selected.login) { await finishTaskWorkspace(task, state, {mode:'handoff', reason:'请完成 X 登录后继续。'}); return 'DRAFT_LOGIN'; }
    const expected = plainText(data.text);
    if (selected.current && (draft.ready || (plainText(selected.current.text)
        && plainText(selected.current.text) !== expected))) {
      await finishTaskWorkspace(task, state, {mode:'handoff', reason:'草稿已打开，等待你检查或继续编辑。'});
      return 'DRAFT_REOPENED';
    }
    const result = await prepareX(data, {page, draft, legacyResume: true,
      saveDraft: () => saveWorkspace(data.workspace_file, state)});
    if (result.state === 'error') throw new Error(result.message);
    if (result.state === 'login') { await finishTaskWorkspace(task, state, {mode:'handoff', reason:'请完成 X 登录后继续。'}); return 'DRAFT_LOGIN'; }
    await finishTaskWorkspace(task, state, {mode:'handoff', reason:'草稿已打开，等待你检查或继续编辑。'});
    return result.state === 'ready' ? 'DRAFT_READY' : 'DRAFT_USER_EDITING';
  } catch (error) {
    if (draftTarget) {
      try {
        if (!(await listTaskSpaces()).some(space => space.id === state.id)) return 'DRAFT_USER_EDITING';
        if (!(await task.tabs()).some(tab => tab.targetId === draftTarget)) {
          await finishTaskWorkspace(task, state, {mode:'handoff', reason:'草稿已打开，等待你检查或继续编辑。'});
          return 'DRAFT_USER_EDITING';
        }
      } catch {}
    }
    await finishTaskWorkspace(task, state, {mode:'handoff', reason:'草稿需要检查，已保留当前内容。'});
    if (error instanceof Error && /[\u3400-\u9fff]/u.test(error.message)) throw error;
    throw new Error('准备 X 草稿时遇到问题，请检查 Ego 中的草稿。');
  }
}

if (globalThis.xPicksDraftRequest) {
  try {
    const data = await readRequest(globalThis.xPicksDraftRequest);
    console.log(await buildDraft(data));
  } catch (error) {
    const message = error instanceof Error && /[\u3400-\u9fff]/u.test(error.message)
      ? error.message : '无法读取本机草稿或媒体。';
    console.log('DRAFT_ERROR ' + message.replace(/[\r\n]+/g, ' '));
    process.exitCode = 1;
  }
}
