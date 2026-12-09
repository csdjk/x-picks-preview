import { readFile, rename, stat, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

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

async function readWorkspace(filename) {
  try {
    const record = JSON.parse(await readFile(filename, 'utf8'));
    return record && typeof record === 'object' && !Array.isArray(record) ? record : {};
  } catch (error) {
    if (error.code === 'ENOENT' || error instanceof SyntaxError) return {};
    throw error;
  }
}

export async function saveWorkspace(filename, state) {
  // The bridge serializes writes. Legacy dedicated-space records stay untouched.
  const record = state.record;
  record.sourceSpaces = { ...record.sourceSpaces, [state.id]: { profileId: state.profileId, drafts: state.drafts } };
  await writeFile(filename + '.tmp', JSON.stringify(record), 'utf8');
  await rename(filename + '.tmp', filename);
}

function selectionPage(url, key, boundMarker = false) {
  try {
    const source = new URL(url);
    if (source.username || source.password) return false;
    const expectedBase = source.origin === 'https://csdjk.github.io' ? '/x-picks-preview/'
      : ['http://127.0.0.1:18741', 'http://localhost:18741'].includes(source.origin) ? '/' : null;
    if (!expectedBase || ![expectedBase, expectedBase + 'index.html'].includes(source.pathname)) return false;
    if (boundMarker) return true; // The short-lived DOM marker below binds the original selection.
    const selected = source.searchParams.getAll('pick');
    return !selected.length || (selected.length === 1 && selected[0] === key.split('/')[1]);
  } catch {
    return false;
  }
}

export async function openWorkspace(data) {
  if (typeof data.source_nonce !== 'string' || !/^[a-f0-9]{32}$/.test(data.source_nonce)) {
    throw new Error('请刷新选题页，再从发布入口重试。');
  }
  const title = 'X 每日选题 · ' + data.source_nonce;
  const deadline = Date.now() + 4000;
  let source;
  do {
    const matches = (await listTaskSpaces()).filter(space => space.recentTabTitles?.includes(title));
    if (matches.length > 1) throw new Error('无法唯一识别本次点击的选题页，请回到该页重试。');
    if (matches.length) { source = matches[0]; break; }
    await sleep(180);
  } while (Date.now() < deadline);
  if (!source) throw new Error('没有找到发起点击的 Ego 选题页。请回到选题页重试，或使用 X 网页版。');

  const record = await readWorkspace(data.workspace_file);
  const previous = record.sourceSpaces?.[source.id];
  const known = previous && previous.profileId === source.profileId;
  let task;
  try {
    if (source.ownership === 'user') task = await claimTaskSpace(source.id);
    else if (source.ownership === 'agentDelegatedToUser') task = await takeOverTaskSpace(source.id);
    else throw new Error('选题页所在空间正由其他任务使用，请稍后重试。');
  } catch (error) {
    if (error instanceof Error && /[\u3400-\u9fff]/u.test(error.message)) throw error;
    throw new Error('Ego 暂未允许操作选题页所在空间，可使用 X 网页版。', {cause: error});
  }
  try {
    const matches = (await task.tabs()).filter(tab => tab.title === title && selectionPage(tab.url, data.draft_key, Boolean(data.source_key)));
    if (matches.length !== 1) throw new Error('无法核对发起点击的选题页和版本，请从原选题页重试。');
    if (data.source_key) {
      const sourceTab = matches[0];
      const sourcePage = sourceTab.label ? task.page(sourceTab.label) : await task.adopt(sourceTab.page);
      const bound = await sourcePage.evaluate(({nonce, key}) => {
        const marker = window.__xPicksSource;
        if (!marker || marker.nonce !== nonce || marker.key !== key || !(marker.expires > Date.now())) return false;
        if (document.title === 'X 每日选题 · ' + nonce) document.title = marker.title || 'X 每日选题';
        delete window.__xPicksSource;
        return true;
      }, {nonce: data.source_nonce, key: data.source_key});
      if (!bound) throw new Error('本次选题操作已过期，请在原页面重试。');
    }
    return { task, state: { id: source.id, profileId: source.profileId, record, drafts: known ? previous.drafts || {} : {} } };
  } catch (error) {
    try { await task.handOff(); } catch {}
    throw error;
  }
}

async function selectDraftPage(task, state, data) {
  const tabs = await task.tabs();
  const open = new Set(tabs.map(tab => tab.targetId));
  for (const [key, draft] of Object.entries(state.drafts)) {
    if (!open.has(draft.target)) delete state.drafts[key];
  }
  const draft = state.drafts[data.draft_key];
  const tab = draft && tabs.find(item => item.targetId === draft.target
    && /^https:\/\/x\.com\//.test(item.url));
  if (tab) {
    const page = tab.label ? task.page(tab.label) : await task.adopt(tab.page);
    if (draft.awaitingLogin && loginPage.test(tab.url)) {
      return { page, draft, login: true };
    }
    const current = await page.evaluate(composerState, { editorSelector, fileSelector });
    // The writer owns the document after handoff, including any edits or removed attachments.
    if (draft.token && current.token === draft.token) return { page, current, draft };
  }
  const page = await task.newPage();
  const target = (await task.tabs()).find(item => item.label === page.label)?.targetId;
  if (!target) throw new Error('没有找到新草稿标签页。');
  state.drafts[data.draft_key] = { target, token: randomUUID(), ready: false };
  await saveWorkspace(data.workspace_file, state);
  return { page, draft: state.drafts[data.draft_key] };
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
  const {task, state} = await openWorkspace(data);
  let draftTarget;
  try {
    const selected = await selectDraftPage(task, state, data);
    const {page, draft} = selected;
    draftTarget = draft.target;
    if (data.activate !== false) await page.cdp('Page.bringToFront', {});
    if (selected.login) { await task.handOff(); return 'DRAFT_LOGIN'; }
    const expected = plainText(data.text);
    if (selected.current && (draft.ready || (plainText(selected.current.text)
        && plainText(selected.current.text) !== expected))) {
      await keepDrafts(task);
      return 'DRAFT_REOPENED';
    }
    const result = await prepareX(data, {page, draft, legacyResume: true,
      saveDraft: () => saveWorkspace(data.workspace_file, state)});
    if (result.state === 'error') throw new Error(result.message);
    if (result.state === 'login') { await task.handOff(); return 'DRAFT_LOGIN'; }
    await keepDrafts(task);
    return result.state === 'ready' ? 'DRAFT_READY' : 'DRAFT_USER_EDITING';
  } catch (error) {
    if (draftTarget) {
      try {
        if (!(await listTaskSpaces()).some(space => space.id === state.id)) return 'DRAFT_USER_EDITING';
        if (!(await task.tabs()).some(tab => tab.targetId === draftTarget)) {
          await keepDrafts(task);
          return 'DRAFT_USER_EDITING';
        }
      } catch {}
    }
    try { await task.handOff(); } catch {}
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
