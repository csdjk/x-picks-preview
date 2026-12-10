// Douyin creator UI adapter. No publish action is performed by preparation.
import {videoAdapter, validateVideoInput, inspectVideo, markExact} from './shortvideo_common.mjs';

export const DOUYIN_ENTRY_URL = 'https://creator.douyin.com/creator-micro/content/upload';
export const DOUYIN_REVIEW_URL = 'https://creator.douyin.com/creator-micro/content/manage';
export const DOUYIN_SELECTORS = Object.freeze({
  title: 'input[placeholder="填写作品标题，为作品获得更多流量"]',
  editor: '[contenteditable="true"][data-slate-editor="true"]',
  upload: 'input[type="file"][accept*="video"]',
  coverEntry: '[class^="coverControl-"]',
  coverImages: '[class^="coverControl-"] img',
  coverModal: '[role="dialog"],.semi-modal',
  // The other semi-upload is the AI reference image input. Never upload there.
  coverFile: '[role="dialog"] .semi-upload[class*="upload-"] input.semi-upload-hidden-input',
  publishCandidates: 'button',
});
export const DOUYIN_CONFIG = Object.freeze({
  key: 'douyin', name: '抖音', host: 'creator.douyin.com', entryUrl: DOUYIN_ENTRY_URL,
  reviewUrl: DOUYIN_REVIEW_URL, successOnClick: true,
  editPaths: ['/creator-micro/content/upload', '/creator-micro/content/post/video'],
  textLimit: 1000, maxBytes: 16 * 1024 ** 3, selectors: DOUYIN_SELECTORS,
  resultHosts: ['www.douyin.com', 'douyin.com'], resultPathPrefixes: ['/video/'],
});
export const validateDouyinInput = data => validateVideoInput(data, DOUYIN_CONFIG);
export const inspectDouyin = page => inspectVideo(page, DOUYIN_CONFIG);

async function uploadCover(page, file) {
  const previous = await page.evaluate(() => [...document.querySelectorAll('[role="dialog"] canvas.lower-canvas')]
    .filter(e => e.checkVisibility({checkOpacity: true, checkVisibilityCSS: true})).map(e => {
      try { const v = e.toDataURL(); return v.length + ':' + v.slice(-180); } catch { return ''; }
    }).join('|'));
  await page.setInputFiles(DOUYIN_SELECTORS.coverFile, [file]);
  await page.waitForFunction(previous => {
    const canvases = [...document.querySelectorAll('[role="dialog"] canvas.lower-canvas')]
      .filter(e => e.checkVisibility({checkOpacity: true, checkVisibilityCSS: true}));
    const current = canvases.map(e => { try { const v = e.toDataURL(); return v.length + ':' + v.slice(-180); } catch { return ''; } }).join('|');
    return !!current && current !== previous && canvases.some(e => e.width > 0 && e.height > 0);
  }, previous, {timeout: 30000});
}

async function cover(input, {page}) {
  if (!input.cover_file_vertical && !input.cover_file_horizontal) return;
  const previous = (await inspectDouyin(page)).coverSignature;
  await page.click(DOUYIN_SELECTORS.coverEntry + ' >> nth=0');
  await page.waitForSelector(DOUYIN_SELECTORS.coverFile, {state: 'attached', timeout: 15000});
  await page.waitForFunction(() => [...document.querySelectorAll('[role="dialog"] canvas.lower-canvas')]
    .some(e => e.width > 0 && e.height > 0), undefined, {timeout: 15000});
  await uploadCover(page, input.cover_file_vertical);
  // On a new upload the native modal offers both orientations in the same flow.
  const hasNext = await page.evaluate(() => [...document.querySelectorAll('[role="dialog"] button')]
    .some(e => e.checkVisibility({checkOpacity: true, checkVisibilityCSS: true}) && e.innerText.trim() === '设置横封面'));
  if (hasNext) {
    await page.click(await markExact(page, '[role="dialog"] button', '设置横封面', 'data-xpicks-dy-next-cover'));
    await page.waitForFunction(() => [...document.querySelectorAll('[role="dialog"]')]
      .some(e => e.checkVisibility({checkOpacity: true, checkVisibilityCSS: true}) && /横封面预览/.test(e.innerText)),
      undefined, {timeout: 10000});
    await uploadCover(page, input.cover_file_horizontal);
  }
  await page.click(await markExact(page, '[role="dialog"] button', '完成', 'data-xpicks-dy-cover-complete'));
  await page.waitForFunction(() => ![...document.querySelectorAll('[role="dialog"]')]
    .some(e => e.checkVisibility({checkOpacity: true, checkVisibilityCSS: true})), undefined, {timeout: 20000});
  if (!hasNext) {
    await page.click(DOUYIN_SELECTORS.coverEntry + ' >> nth=1');
    await page.waitForSelector(DOUYIN_SELECTORS.coverFile, {state: 'attached', timeout: 15000});
    await uploadCover(page, input.cover_file_horizontal);
    await page.click(await markExact(page, '[role="dialog"] button', '完成', 'data-xpicks-dy-cover-complete'));
    await page.waitForFunction(() => ![...document.querySelectorAll('[role="dialog"]')]
      .some(e => e.checkVisibility({checkOpacity: true, checkVisibilityCSS: true})), undefined, {timeout: 20000});
  }
  await page.click(await markExact(page, 'div,span', '预览视频', 'data-xpicks-dy-preview-video'));
  await page.waitForFunction(() => {const v=document.querySelector('video');return v && (v.currentSrc || v.src) && v.readyState >= 2;},undefined,{timeout:15000});
  await page.waitForFunction(previous => {
    const imgs = [...document.querySelectorAll('[class^="coverControl-"] img')];
    return imgs.length === 2 && imgs.every(e => e.complete && e.naturalWidth > 0)
      && JSON.stringify(imgs.map(e => { const u = new URL(e.src); return u.origin + u.pathname; })) !== previous;
  }, previous, {timeout: 15000});
}

async function declaration(input, {page}) {
  // Do not let a platform's remembered cross-post setting publish to an unselected destination.
  const crosspost = await page.evaluate(() => [...document.querySelectorAll('input[type=checkbox]')]
    .find(e => e.parentElement?.innerText.trim() === '不同时发布')?.checked);
  if (crosspost === false) {
    await page.click(await markExact(page, 'label,div', '不同时发布', 'data-xpicks-dy-no-crosspost'));
    await page.waitForFunction(() => [...document.querySelectorAll('input[type=checkbox]')]
      .some(e => e.parentElement?.innerText.trim() === '不同时发布' && e.checked), undefined, {timeout: 10000});
  }
  const expected = input.ai_generated ? '内容由AI生成' : input.source_url ? '内容为转载信息' : '';
  if (!expected) return;
  const current = await inspectDouyin(page);
  if (current.declaration && current.declaration !== expected) throw new Error('抖音已有其他作者声明，已保留，请查看草稿。');
  await page.click('[class^="selectText-"]');
  await page.waitForSelector('.semi-modal', {state: 'visible', timeout: 10000});
  await page.click(await markExact(page, '.semi-modal label.semi-radio', expected, 'data-xpicks-dy-declaration-option'));
  if (!input.ai_generated) {
    await page.waitForFunction(() => [...document.querySelectorAll('.semi-modal label.semi-radio')]
      .some(e => e.innerText === '取材站外'), undefined, {timeout: 10000});
    await page.click(await markExact(page, '.semi-modal label.semi-radio', '取材站外', 'data-xpicks-dy-external'));
  }
  await page.click(await markExact(page, '.semi-modal button', '确定', 'data-xpicks-dy-declaration-confirm'));
  await page.waitForFunction(() => ![...document.querySelectorAll('.semi-modal')]
    .some(e => e.checkVisibility({checkOpacity: true, checkVisibilityCSS: true})), undefined, {timeout: 15000});
  await page.waitForFunction(expected => [...document.querySelectorAll('[class^="selectText-"]')]
    .some(e => e.innerText.trim() === expected), expected, {timeout: 10000});
}
const adapter = videoAdapter(DOUYIN_CONFIG, {cover, declaration});
export const prepareDouyin = adapter.prepare;
export const publishDouyin = adapter.publish;
