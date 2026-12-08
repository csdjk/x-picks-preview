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
  if (typeof data.text !== 'string' || !data.text.trim() || typeof data.media_file !== 'string'
      || !path.isAbsolute(data.media_file) || !/^(image\/(jpeg|png|gif|webp)|video\/(mp4|quicktime))$/.test(data.mime)) {
    throw new Error('草稿正文或媒体格式不完整。');
  }
  if (!path.isAbsolute(data.workspace_file || '') || typeof data.draft_key !== 'string' || !data.draft_key) {
    throw new Error('缺少本机草稿工作区记录。');
  }
  const file = await stat(data.media_file);
  if (!file.isFile() || !file.size) throw new Error('本机媒体文件为空。');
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
  return {
    available: true, token: editor.dataset.xPicksEditor, text,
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

async function saveWorkspace(filename, state) {
  // The bridge serializes writes. Legacy dedicated-space records stay untouched.
  const record = state.record;
  record.sourceSpaces = { ...record.sourceSpaces, [state.id]: { profileId: state.profileId, drafts: state.drafts } };
  await writeFile(filename + '.tmp', JSON.stringify(record), 'utf8');
  await rename(filename + '.tmp', filename);
}

function selectionPage(url, key) {
  try {
    const source = new URL(url);
    if (source.username || source.password) return false;
    const expectedBase = source.origin === 'https://csdjk.github.io' ? '/x-picks-preview/'
      : ['http://127.0.0.1:18741', 'http://localhost:18741'].includes(source.origin) ? '/' : null;
    if (!expectedBase || ![expectedBase, expectedBase + 'index.html'].includes(source.pathname)) return false;
    const selected = source.searchParams.getAll('pick');
    return !selected.length || (selected.length === 1 && selected[0] === key.split('/')[1]);
  } catch {
    return false;
  }
}

async function openWorkspace(data) {
  if (typeof data.source_nonce !== 'string' || !/^[a-f0-9]{32}$/.test(data.source_nonce)) {
    throw new Error('请刷新选题页，再点「去 X 发帖」。');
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
    const matches = (await task.tabs()).filter(tab => tab.title === title && selectionPage(tab.url, data.draft_key));
    if (matches.length !== 1) throw new Error('无法核对发起点击的选题页和版本，请从原选题页重试。');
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

async function keepDrafts(task) {
  // Keeping the managed pages releases their labels. Earlier, unadopted kept tabs survive
  // alongside them, so a long-lived space does not exhaust Ego's managed page budget.
  const keep = (await task.pages()).map(page => page.label);
  if (keep.length) await task.finish({ keep });
  else await task.handOff();
}

export async function buildDraft(data) {
  const { task, state } = await openWorkspace(data);
  let stage = '打开 X 编辑器';
  let draftTarget;
  try {
    const selected = await selectDraftPage(task, state, data);
    const { page, draft } = selected;
    draftTarget = draft.target;
    const inspect = bindToken => page.evaluate(composerState, { editorSelector, fileSelector, bindToken });
    const expected = plainText(data.text);
    let current = selected.current;

    // Focus only on the user's click. Upload completion should not refocus a window they left.
    if (data.activate !== false) await page.cdp('Page.bringToFront', {});
    if (selected.login) {
      await task.handOff();
      return 'DRAFT_LOGIN';
    }
    if (current && (draft.ready || (plainText(current.text) && plainText(current.text) !== expected))) {
      await keepDrafts(task);
      return 'DRAFT_REOPENED';
    }
    if (!current) {
      await page.goto('https://x.com/compose/post');
      try {
        await page.waitForSelector(editorSelector, { timeout: 25000 });
      } catch {
        if (loginPage.test(await page.url())) {
          draft.awaitingLogin = true;
          await saveWorkspace(data.workspace_file, state);
          await task.handOff();
          return 'DRAFT_LOGIN';
        }
        throw new Error('请在本机 Ego 浏览器完成 X 登录或验证后重试。');
      }
      current = await inspect(draft.token);
      if (current.token !== draft.token || plainText(current.text || '') || current.anyMedia) throw new Error('X 打开的编辑器中已有内容，请先处理已有草稿。');
    }
    if (!current.available || current.inputs !== 1) throw new Error('没有找到可唯一识别的 X 附件控件。');
    if (!plainText(current.text)) {
      stage = '填写正文';
      await page.focus(editorSelector);
      await page.keyboard.paste({ text: data.text });
      current = await inspect();
    }
    if (current.token !== draft.token || plainText(current.text || '') !== expected) {
      await keepDrafts(task);
      return 'DRAFT_USER_EDITING';
    }

    stage = '添加媒体';
    // A previous attempt may already have attached this file and still be processing.
    if (!current.anyMedia) await page.setInputFiles(fileSelector, [data.media_file]);
    const deadline = Date.now() + 140000;
    let firstReady = 0;
    while (Date.now() < deadline) {
      current = await inspect();
      if (current.token !== draft.token || plainText(current.text || '') !== expected) {
        await keepDrafts(task);
        return 'DRAFT_USER_EDITING';
      }
      if (current.rejected) throw new Error('X 未接受这个媒体文件，请检查格式、尺寸和时长。');
      const preview = data.mime.startsWith('video/') ? current.video : current.image;
      if (preview && current.canPost && !current.busy) {
        if (!firstReady) firstReady = Date.now();
        if (Date.now() - firstReady >= 1200) {
          draft.ready = true;
          await saveWorkspace(data.workspace_file, state);
          await keepDrafts(task);
          return 'DRAFT_READY';
        }
      } else {
        firstReady = 0;
      }
      await sleep(400);
    }
    throw new Error('X 尚未确认媒体预览已就绪，请在已打开的草稿中查看进度。');
  } catch (error) {
    // Closing a draft or its space is a user action, even if it interrupts an SDK wait.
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
    throw new Error(stage + '时遇到问题，请检查本机 Ego 浏览器中的草稿。');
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
