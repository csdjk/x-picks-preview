import { readFile, stat } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const editorSelector = '[role="dialog"] [contenteditable="true"][data-testid="tweetTextarea_0"]';
const fileSelector = '[role="dialog"] input[type="file"][data-testid="fileInput"]';

function plainText(value) {
  return value.replace(/[\u200b\ufeff]/g, '').replace(/\s+/gu, ' ').trim();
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
  const file = await stat(data.media_file);
  if (!file.isFile() || !file.size) throw new Error('本机媒体文件为空。');
  return data;
}

// Read only the newly opened modal. The home timeline can contain unrelated media and editors.
function composerState({ editorSelector, fileSelector }) {
  if (location.origin !== 'https://x.com') return { available: false };
  const editors = [...document.querySelectorAll(editorSelector)].filter(el => el.getBoundingClientRect().width > 0);
  if (editors.length !== 1) return { available: false };
  const editor = editors[0];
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
  return {
    available: true, text: editor.innerText, inputs: dialog.querySelectorAll(fileSelector).length,
    anyMedia: media.length > 0 || remove || video, video, image, remove, busy,
    canPost: Boolean(button && !button.disabled && button.getAttribute('aria-disabled') !== 'true'),
    rejected: /上传失败|无法上传|不支持.{0,12}(视频|图片)|媒体.{0,12}(错误|失败)|failed to upload|could not be uploaded|media.*(?:failed|error)/i.test(errors)
  };
}

async function buildDraft(data) {
  const task = await taskSpace('X 选题草稿 ' + randomUUID().slice(0, 12));
  const page = task.page('p1');
  const state = () => page.evaluate(composerState, { editorSelector, fileSelector });
  let stage = '打开 X 编辑器';
  try {
    await page.goto('https://x.com/compose/post');
    try {
      await page.waitForSelector(editorSelector, { timeout: 25000 });
    } catch {
      throw new Error('请在本机 Ego 浏览器完成 X 登录或验证后重试。');
    }
    const start = await state();
    if (!start.available || start.inputs !== 1) throw new Error('没有找到可唯一识别的 X 附件控件。');
    if (plainText(start.text) || start.anyMedia) throw new Error('X 打开的编辑器中已有内容，请先处理已有草稿。');

    stage = '填写正文';
    await page.focus(editorSelector);
    await page.keyboard.paste({ text: data.text });
    const expected = plainText(data.text);
    const typed = await state();
    if (!typed.available || plainText(typed.text) !== expected) throw new Error('X 编辑器中的正文与选题不一致。');
    if (typed.anyMedia) throw new Error('编辑器中已有媒体，请检查正在编辑的草稿。');

    stage = '添加媒体';
    await page.setInputFiles(fileSelector, [data.media_file]);
    const deadline = Date.now() + 140000;
    let firstReady = 0;
    while (Date.now() < deadline) {
      const current = await state();
      if (!current.available || plainText(current.text) !== expected) throw new Error('草稿正文在上传期间发生了变化。');
      if (current.rejected) throw new Error('X 未接受这个媒体文件，请检查格式、尺寸和时长。');
      const preview = data.mime.startsWith('video/') ? current.video : current.image;
      if (preview && current.canPost && !current.busy) {
        if (!firstReady) firstReady = Date.now();
        if (Date.now() - firstReady >= 1200) {
          await page.cdp('Page.bringToFront', {});
          await task.finish({ keep: ['p1'] });
          return;
        }
      } else {
        firstReady = 0;
      }
      await sleep(400);
    }
    throw new Error('X 尚未确认媒体预览已就绪，请在已打开的草稿中查看进度。');
  } catch (error) {
    // Leave a partial draft under user control, including on a login wall or upload timeout.
    try { await task.handOff(); } catch {}
    if (error instanceof Error && /[\u3400-\u9fff]/u.test(error.message)) throw error;
    throw new Error(stage + '时遇到问题，请检查本机 Ego 浏览器中的草稿。');
  }
}

try {
  const data = await readRequest(globalThis.xPicksDraftRequest);
  await buildDraft(data);
  console.log('DRAFT_READY');
} catch (error) {
  const message = error instanceof Error && /[\u3400-\u9fff]/u.test(error.message)
    ? error.message : '无法读取本机草稿或媒体。';
  console.log('DRAFT_ERROR ' + message.replace(/[\r\n]+/g, ' '));
  process.exitCode = 1;
}
