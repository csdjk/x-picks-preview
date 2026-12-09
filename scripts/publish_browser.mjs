import {readFile, stat} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import path from 'node:path';
import {openWorkspace, saveWorkspace, keepDrafts, prepareX, publishX} from './x_draft.mjs';
import {prepareXhs, publishXhs} from './xhs_publish.mjs';

const originFor = {x: 'https://x.com', xhs: 'https://creator.xiaohongshu.com'};
const homeFor = {x: 'https://x.com/compose/post', xhs: 'https://creator.xiaohongshu.com/publish/publish?source=official'};
const reviewFor = {x: 'https://x.com/home', xhs: 'https://creator.xiaohongshu.com/'};
const methods = {x: {prepare: prepareX, publish: publishX}, xhs: {prepare: prepareXhs, publish: publishXhs}};
const output = event => console.log('PUBLISH_EVENT ' + JSON.stringify(event));

async function cancelled(filename) {
  try { return JSON.parse(await readFile(filename, 'utf8')).cancel === true; }
  catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}

function verifyRequest(data) {
  if (!data || !['prepare', 'publish', 'open'].includes(data.action) || !path.isAbsolute(data.workspace_file || '')
      || !path.isAbsolute(data.cancel_file || '') || typeof data.draft_key !== 'string'
      || !/^[a-f0-9]{32}$/.test(data.source_nonce || '') || !Array.isArray(data.platforms)
      || !data.platforms.length || data.platforms.length > 2 || new Set(data.platforms).size !== data.platforms.length
      || data.platforms.some(p => !methods[p]) || (data.action === 'publish' && data.confirm_publish !== true)
      || !data.actions || Object.keys(data.actions).length !== data.platforms.length
      || data.platforms.some(p => !['prepare', 'publish', 'open'].includes(data.actions[p])
        || (data.actions[p] === 'publish' && data.confirm_publish !== true)
        || ((data.action === 'open') !== (data.actions[p] === 'open')))) {
    throw new Error('发布请求不完整，请从选题页重试。');
  }
}

async function selectPage(task, state, data, platform) {
  const key = data.draft_key + '/' + platform + '/' + (data.revisions[platform] || 0);
  const tabs = await task.tabs();
  const previous = state.drafts[key];
  const tab = previous && tabs.find(tab => tab.targetId === previous.target && (
    tab.url.startsWith(originFor[platform] + '/') || (platform === 'xhs' && tab.url.startsWith('https://www.xiaohongshu.com/'))));
  if (tab) {
    const page = tab.label ? task.page(tab.label) : await task.adopt(tab.page);
    return {page, draft: previous, saveDraft: () => saveWorkspace(data.workspace_file, state)};
  }
  if (data.action !== 'open' && previous?.submission_started) {
    return {draft: previous, locked: true};
  }
  const page = await task.newPage();
  const target = (await task.tabs()).find(tab => tab.label === page.label)?.targetId;
  if (!target) throw new Error('没有找到平台编辑标签页。');
  const draft = previous?.submission_started ? {...previous, target}
    : {target, token: randomUUID(), ready: false};
  state.drafts[key] = draft;
  await saveWorkspace(data.workspace_file, state);
  return {page, draft, created: true, saveDraft: () => saveWorkspace(data.workspace_file, state)};
}

export async function runPublish(data, {workspace = openWorkspace, adapters = methods, complete = keepDrafts, emit = output} = {}) {
  verifyRequest(data);
  if (await cancelled(data.cancel_file)) {
    return {platforms: Object.fromEntries(data.platforms.map(p => [p, {state:'cancelled', message:'已取消。'}]))};
  }
  const {task, state} = await workspace(data);
  const result = {platforms:{}};
  let failed = false;
  try {
    for (const platform of data.platforms) {
      if (await cancelled(data.cancel_file)) {
        result.platforms[platform] = {state:'cancelled', message:'已取消。'};
        emit({platform, ...result.platforms[platform]});
        continue;
      }
      let context;
      try {
        context = await selectPage(task, state, data, platform);
        const intent = data.actions[platform];
        const part = {...data.copy[platform], draft_key: data.draft_key,
          confirm_publish: intent === 'publish' && data.confirm_publish === true};
        if (data.action === 'open') {
          if (context.created && !context.draft.submission_started && !context.draft.published) {
            emit({platform, state:'preparing', message:'正在恢复草稿…'});
            result.platforms[platform] = await adapters[platform].prepare({...part, confirm_publish:false}, context);
            emit({platform, ...result.platforms[platform]});
          } else if ((await context.page.url()) === 'about:blank') {
            await context.page.goto(context.draft.url || reviewFor[platform]);
          }
          await context.page.cdp('Page.bringToFront', {});
          continue;
        }
        if (context.locked || context.draft.submission_started) {
          result.platforms[platform] = context.draft.published
            ? {state:'published', message:'已发布。', url: context.draft.url}
            : {state:'uncertain', message:'已经提交过，请先到平台核对结果。', url:context.draft.url};
          emit({platform, ...result.platforms[platform]});
          continue;
        }
        emit({platform, state:'preparing', message:'正在上传素材并填写文案…'});
        let report = await adapters[platform].prepare(part, context);
        if (report.state === 'ready' && intent === 'publish') {
          if (await cancelled(data.cancel_file)) {
            report = {state:'cancelled', message:'已取消发布，草稿已保留。'};
          } else {
            emit({platform, state:'publishing', message:'正在提交发布…'});
            report = await adapters[platform].publish(part, context);
          }
        }
        result.platforms[platform] = report;
        emit({platform, ...report});
      } catch (error) {
        failed = true;
        const started = context?.draft?.submission_started;
        const report = {state:started ? 'uncertain' : 'error',
          message:started ? '发布结果待核对，请打开平台查看。' : (error.message || '平台暂时无法操作，请重试。')};
        result.platforms[platform] = report;
        emit({platform, ...report});
      }
    }
    if (failed) await task.handOff();
    else await complete(task);
    return result;
  } catch (error) {
    try { await task.handOff(); } catch {}
    throw error;
  }
}

if (globalThis.xPicksPublishRequest) {
  try {
    const filename = globalThis.xPicksPublishRequest;
    if (!path.isAbsolute(filename) || (await stat(filename)).size > 40000) throw new Error('本机发布请求无效。');
    const request = JSON.parse(await readFile(filename, 'utf8'));
    console.log('PUBLISH_RESULT ' + JSON.stringify(await runPublish(request)));
  } catch (error) {
    console.log('PUBLISH_RESULT ' + JSON.stringify({error: error.message || '无法打开发布工作区。'}));
    process.exitCode = 1;
  }
}
