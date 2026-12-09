// Kuaishou creator UI adapter; the caller owns the task Space and final handoff.
import {videoAdapter, validateVideoInput, inspectVideo, markExact} from './shortvideo_common.mjs';

export const KUAISHOU_ENTRY_URL = 'https://cp.kuaishou.com/article/publish/video';
export const KUAISHOU_REVIEW_URL = 'https://cp.kuaishou.com/article/manage/video';
export const KUAISHOU_SELECTORS = Object.freeze({
  title: '', editor: '#work-description-edit[contenteditable="true"]',
  upload: 'input[type="file"][accept*="video"]',
  coverEntry: '[class*="_cover-full-editor_"]',
  coverImages: '[class*="_default-cover_"] img',
  coverModal: '.ant-modal-content',
  coverFile: '.ant-modal-content input[type="file"]',
  publishCandidates: '[class*="_button-primary_"]',
});
export const KUAISHOU_CONFIG = Object.freeze({
  key: 'kuaishou', name: '快手', host: 'cp.kuaishou.com', entryUrl: KUAISHOU_ENTRY_URL,
  reviewUrl: KUAISHOU_REVIEW_URL, editPaths: ['/article/publish/video'],
  // Native UI has a single caption and no exposed maxLength. 500 is our conservative product budget.
  textLimit: 500, maxBytes: 12 * 1024 ** 3, selectors: KUAISHOU_SELECTORS,
  resultHosts: ['www.kuaishou.com', 'kuaishou.com'], resultPathPrefixes: ['/short-video/'],
});
export const validateKuaishouInput = data => validateVideoInput(data, KUAISHOU_CONFIG);
export const inspectKuaishou = page => inspectVideo(page, KUAISHOU_CONFIG);

async function cover(input, {page}) {
  if (!input.cover_file) return;
  const previous = (await inspectKuaishou(page)).coverSignature;
  await page.click(KUAISHOU_SELECTORS.coverEntry);
  await page.waitForSelector('.ant-modal-content', {state: 'visible', timeout: 15000});
  // Wait for native first-frame initialization; it can reset the active tab if clicked too early.
  await page.waitForFunction(() => {const c=document.querySelector('.ant-modal-content canvas[class*="_cutter-raw_"]');return c && c.width > 0 && c.height > 0;},undefined,{timeout:20000});
  const uploadTab = await markExact(page, '.ant-modal-content div', '上传封面', 'data-xpicks-ks-cover-tab');
  await page.click(uploadTab);
  await page.waitForFunction(() => [...document.querySelectorAll('.ant-modal-content [class*="_header-title-item-active_"]')]
    .some(e => e.innerText.trim() === '上传封面'),undefined,{timeout:10000});
  await page.waitForSelector(KUAISHOU_SELECTORS.coverFile, {state: 'attached', timeout: 10000});
  await page.setInputFiles(KUAISHOU_SELECTORS.coverFile, [input.cover_file]);
  await page.waitForFunction(() => {
    const canvas = document.querySelector('.ant-modal-content canvas[class*="_cutter-raw_"]');
    return !!(canvas && canvas.width > 0 && canvas.height > 0 && /清空上传/.test(document.querySelector('.ant-modal-content')?.innerText || ''));
  }, undefined, {timeout: 30000});
  await page.click(await markExact(page, '.ant-modal-content button', '确认', 'data-xpicks-ks-cover-confirm'));
  await page.waitForFunction(() => ![...document.querySelectorAll('.ant-modal-content')]
    .some(e => e.checkVisibility({checkOpacity: true, checkVisibilityCSS: true})), undefined, {timeout: 15000});
  await page.waitForFunction(previous => {
    const nodes = [...document.querySelectorAll('[class*="_default-cover_"] img')];
    return nodes.length && nodes.every(e => e.complete && e.naturalWidth > 0)
      && JSON.stringify(nodes.map(e => e.src.startsWith('blob:') ? e.src : new URL(e.src).origin + new URL(e.src).pathname)) !== previous;
  }, previous, {timeout: 15000});
}

async function declaration(input, {page}) {
  const expected = input.ai_generated ? '内容为AI生成' : input.source_url ? '素材来源于网络' : '';
  if (!expected) return;
  const current = await inspectKuaishou(page);
  if (current.declaration && current.declaration !== expected) throw new Error('快手已有其他作者声明，已保留，请查看草稿。');
  if (!current.declaration) {
    const entry = await markExact(page, '.ant-select-selector', '为作品添加补充说明', 'data-xpicks-ks-declaration');
    await page.click(entry);
    await page.waitForSelector('.ant-select-item-option-content', {state: 'visible', timeout: 10000});
    await page.click(await markExact(page, '.ant-select-item-option-content', expected, 'data-xpicks-ks-declaration-option'));
    await page.waitForFunction(expected => [...document.querySelectorAll('.ant-select-selection-item')]
      .some(e => e.innerText.trim() === expected), expected, {timeout: 10000});
  }
  if (!input.ai_generated && input.source_url) {
    // Native "network source" reveals a source radio and defaults its event date to today.
    // Share attribution truthfully; no event date/location is known for this footage.
    await page.waitForFunction(() => [...document.querySelectorAll('label.ant-radio-wrapper')]
      .some(e => e.innerText === '其他平台'), undefined, {timeout: 10000});
    const outside = await markExact(page, 'label.ant-radio-wrapper', '其他平台', 'data-xpicks-ks-outside');
    const selected = await page.evaluate(() => document.querySelector('[data-xpicks-ks-outside] input')?.checked);
    if (!selected) await page.click(outside);
    await page.waitForFunction(() => document.querySelector('[data-xpicks-ks-outside] input')?.checked,
      undefined, {timeout: 10000});
    const date = await page.evaluate(() => document.querySelector('input[placeholder="请选择日期"]')?.value || '');
    if (date) {
      await page.hover('.ant-picker');
      await page.click('.ant-picker-clear');
      await page.waitForFunction(() => document.querySelector('input[placeholder="请选择日期"]')?.value === '',
        undefined, {timeout: 10000});
    }
  }
}
const adapter = videoAdapter(KUAISHOU_CONFIG, {cover, declaration});
export const prepareKuaishou = adapter.prepare;
export const publishKuaishou = adapter.publish;
