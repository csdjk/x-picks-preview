import {appendFileSync} from 'node:fs';
import {readFile, stat} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import path from 'node:path';
import {prepareX, publishX} from './x_draft.mjs';
import {prepareXhs, publishXhs} from './xhs_publish.mjs';
import {prepareDouyin, publishDouyin} from './douyin_publish.mjs';
import {prepareKuaishou, publishKuaishou} from './kuaishou_publish.mjs';
import {isLegacyKuaishouBodyDraft} from './shortvideo_common.mjs';
import {prepareBilibili, publishBilibili} from './bilibili_publish.mjs';
import {prepareChannels, publishChannels} from './channels_publish.mjs';
import {openTaskWorkspace, saveTaskWorkspace, finishTaskWorkspace, cleanupTaskWorkspace, hasTaskControl, hasPendingDrafts} from './task_space.mjs';

const originsFor = {
  x: ['https://x.com'], xhs: ['https://creator.xiaohongshu.com','https://www.xiaohongshu.com'],
  douyin: ['https://creator.douyin.com','https://www.douyin.com'],
  kuaishou: ['https://cp.kuaishou.com','https://www.kuaishou.com'],
  bilibili: ['https://member.bilibili.com','https://www.bilibili.com'],
  channels: ['https://channels.weixin.qq.com'],
};
const reviewFor = {x:'https://x.com/home',xhs:'https://creator.xiaohongshu.com/',
  douyin:'https://creator.douyin.com/creator-micro/content/manage',
  kuaishou:'https://cp.kuaishou.com/article/manage/video',
  bilibili:'https://member.bilibili.com/platform/upload-manager/article',
  channels:'https://channels.weixin.qq.com/platform/post/list'};
const methods = {
  x:{prepare:prepareX,publish:publishX},xhs:{prepare:prepareXhs,publish:publishXhs},
  douyin:{prepare:prepareDouyin,publish:publishDouyin},kuaishou:{prepare:prepareKuaishou,publish:publishKuaishou},
  bilibili:{prepare:prepareBilibili,publish:publishBilibili},channels:{prepare:prepareChannels,publish:publishChannels},
};
const platformURL = (platform, value) => {
  try {
    const url = new URL(value);
    return !url.username && !url.password && originsFor[platform].includes(url.origin);
  } catch { return false; }
};
// Ego can deliver console output in a single batch at the end of a round.
// The request directory belongs to just this invocation, including retries.
let eventNumber = 0;
const output = event => {
  if (globalThis.xPicksPublishProgress && globalThis.xPicksPublishRequest) {
    const line = JSON.stringify({...event, _progress: ++eventNumber});
    try {
      appendFileSync(path.join(path.dirname(globalThis.xPicksPublishRequest), 'events.ndjson'), line + '\n', 'utf8');
    } catch { /* The ordinary CLI stream still carries the same event. */ }
    console.log('PUBLISH_EVENT ' + line);
  } else {
    console.log('PUBLISH_EVENT ' + JSON.stringify(event));
  }
};
const platformNames = {x:'X',xhs:'小红书',douyin:'抖音',kuaishou:'快手',bilibili:'B 站',channels:'视频号'};
// A platform may need manual review without preventing independent approved platforms
// from finishing. Only a browser-level interruption stops the whole owned Space.
const blocksWorkspace = report => report?.workspace_blocked === true || report?.control_required === true
  || report?.interruption === 'workspace'
  || /通知权限|浏览器权限|permission.?prompt|browser.{0,30}permission|EGO_.*(?:CONTROL|USER|INACTIVE)|user.?control|control.{0,20}(?:user|lost)|控制权|手动接管|space.*(?:inactive|unassigned)/i.test(report?.message || '');
const needsUser = report => ['login', 'user_editing', 'uncertain', 'blocked'].includes(report?.state)
  || blocksWorkspace(report)
  || /验证码|安全验证|二次验证|登录|requires? (?:user|manual)/i.test(report?.message || '');

async function cancelled(filename) {
  try { return JSON.parse(await readFile(filename, 'utf8')).cancel === true; }
  catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}

function verifyRequest(data) {
  if (!data || !['prepare', 'publish', 'open'].includes(data.action) || !path.isAbsolute(data.workspace_file || '')
      || !path.isAbsolute(data.cancel_file || '') || typeof data.draft_key !== 'string'
      || !/^[a-f0-9]{32}$/.test(data.source_nonce || '') || !Array.isArray(data.platforms)
      || !data.platforms.length || data.platforms.length > Object.keys(methods).length || new Set(data.platforms).size !== data.platforms.length
      || data.platforms.some(p => !methods[p]) || (data.action === 'publish' && data.confirm_publish !== true)
      || !data.copy || !data.revisions || data.platforms.some(p => !data.copy[p])
      || !data.actions || Object.keys(data.actions).length !== data.platforms.length
      || data.platforms.some(p => !['prepare', 'publish', 'open'].includes(data.actions[p])
        || (data.actions[p] === 'publish' && data.confirm_publish !== true)
        || ((data.action === 'open') !== (data.actions[p] === 'open')))) {
    throw new Error('发布请求不完整，请从选题页重试。');
  }
}

async function selectPage(task, state, data, platform, save) {
  const key = data.draft_key + '/' + platform + '/' + (data.revisions[platform] || 0);
  const tabs = await task.tabs();
  const previous = state.drafts[key];
  const tab = previous && tabs.find(tab => tab.targetId === previous.target && platformURL(platform, tab.url));
  if (tab) {
    const page = tab.label ? task.page(tab.label) : await task.adopt(tab.page);
    return {page, draft: previous, resumeDraft: previous.resumeDraft, freshUpload: previous.freshUpload === true,
      saveDraft: () => save(data.workspace_file, state)};
  }
  const submitted = previous?.submission_started || previous?.published;
  if (data.action !== 'open' && submitted) return {draft: previous, locked: true};
  const used = new Set(Object.values(state.drafts).map(draft => draft.target));
  const blank = tabs.find(tab => tab.label && tab.openedBy === 'agent' && tab.url === 'about:blank' && !used.has(tab.targetId));
  const page = blank ? task.page(blank.label) : await task.newPage();
  const target = (await task.tabs()).find(tab => tab.label === page.label)?.targetId;
  if (!target) throw new Error('没有找到平台编辑标签页。');
  // A lost editor may retain only the original, same-revision recovery candidate.
  // Per-page review proof is deliberately not inherited by the replacement target.
  const restore = !submitted && ['douyin','kuaishou'].includes(platform)
    ? (previous?.ready ? previous : previous?.resumeDraft ||
      (platform === 'kuaishou' && isLegacyKuaishouBodyDraft(previous) ? previous : null)) : null;
  const resumeDraft = restore ? {...restore, resumeDraft: undefined} : undefined;
  const draft = submitted ? {...previous, target} : {target, token: randomUUID(), ready: false,
    ...(resumeDraft ? {resumeDraft} : {}),
    ...(platform === 'kuaishou' && previous?.freshUpload ? {freshUpload:true} : {})};
  state.drafts[key] = draft;
  await save(data.workspace_file, state);
  return {page, draft, created: true, resumeDraft, freshUpload: draft.freshUpload === true,
    saveDraft: () => save(data.workspace_file, state)};
}

// Kuaishou sometimes restores a different native video after an upload starts.
// Isolate it in its original tab. It must survive cleanup even if the new post succeeds.
async function separateKuaishouUpload(task, state, data, context, save) {
  const key = data.draft_key + '/kuaishou/' + (data.revisions.kuaishou || 0);
  const previous = state.drafts[key];
  if (previous !== context.draft || !previous?.kuaishou?.upload_started || previous.ready
      || previous.submission_started || previous.published || previous.freshUpload
      || state.drafts[key + '/preserved']) return null;
  const page = await task.newPage();
  const tab = (await task.tabs()).find(t => t.label === page.label && t.openedBy === 'agent'
    && t.url === 'about:blank' && t.targetId && t.targetId !== previous.target);
  if (!tab) throw new Error('没有找到新的快手上传页，已保留原草稿。');
  const draft = {target:tab.targetId, token:randomUUID(), ready:false, freshUpload:true};
  state.drafts[key + '/preserved'] = previous;
  state.drafts[key] = draft;
  const saveDraft = () => save(data.workspace_file, state);
  if (await saveDraft() === false) throw new Error('无法保存新上传页记录，已停止操作。');
  return {page, draft, created:true, freshUpload:true, saveDraft};
}

export async function runPublish(data, {
  workspace = openTaskWorkspace, adapters = methods, complete = finishTaskWorkspace,
  save = saveTaskWorkspace, control = hasTaskControl, emit = output,
} = {}) {
  verifyRequest(data);
  if (await cancelled(data.cancel_file)) {
    return {platforms: Object.fromEntries(data.platforms.map(p => [p, {state:'cancelled', message:'已取消。'}]))};
  }
  const {task, state} = await workspace(data);
  const result = {platforms:{}};
  let manual = data.action === 'open';
  const report = (platform, value) => {
    result.platforms[platform] = value;
    manual ||= needsUser(value) || value?.keep_draft_workspace === true || value?.state === 'ready';
    emit({platform, ...value});
  };
  const paused = (message = '任务 Space 已暂停，恢复控制后可继续。', blockedBy = 'workspace') =>
    ({state:'blocked', message, blocked_by:blockedBy});
  const retainRemaining = (start, message, blockedBy) => {
    manual = true;
    for (const platform of data.platforms.slice(start)) if (!result.platforms[platform]) report(platform, paused(message, blockedBy));
  };
  const stopForWorkspace = (start, value, platform) => {
    const reason = String(value?.message || '浏览器需要处理权限或恢复控制。').slice(0, 220);
    retainRemaining(start, (platform ? platformNames[platform] + '：' : '') + reason, platform || 'workspace');
  };
  const handoffReason = () => {
    if (data.action === 'open') return '请在任务 Space 中查看草稿。';
    const pending = Object.entries(result.platforms).filter(([,value]) => (needsUser(value) || value.keep_draft_workspace === true || ['ready','error'].includes(value.state)) && value.state !== 'blocked');
    if (pending.length) return pending.map(([platform,value]) =>
      platformNames[platform] + '：' + String(value.message || (value.state === 'ready' ? '草稿已准备，编辑页已保留，可继续发布。' : '请核对平台状态。')).slice(0, 90)).join('；').slice(0, 300);
    if (Object.keys(state.drafts).some(key => key.endsWith('/preserved'))) return '原快手草稿已保留在任务 Space 中。';
    return Object.values(result.platforms).find(value => value.state === 'blocked')?.message || '待你在任务 Space 中处理。';
  };
  emit({workspace:{state:'running'}});
  try {
    for (let index = 0; index < data.platforms.length; index++) {
      const platform = data.platforms[index];
      if (!await control(state)) { retainRemaining(index); break; }
      if (await cancelled(data.cancel_file)) { report(platform, {state:'cancelled', message:'已取消。'}); continue; }
      let context;
      try {
        context = await selectPage(task, state, data, platform, save);
        const intent = data.actions[platform];
        const part = {...data.copy[platform], draft_key: data.draft_key,
          confirm_publish: intent === 'publish' && data.confirm_publish === true};
        if (platform !== 'kuaishou' || data.action !== 'publish' || !part.confirm_publish || part.resume_legacy_cover !== true) {
          delete part.resume_legacy_cover;
        }
        if (data.action === 'open') {
          if (context.created && !context.draft.submission_started && !context.draft.published) {
            emit({platform, state:'preparing', message:'正在恢复草稿…'});
            const value = await adapters[platform].prepare({...part, confirm_publish:false}, context);
            report(platform, value);
            if (blocksWorkspace(value)) { stopForWorkspace(index + 1, value, platform); break; }
            if (!await control(state)) { retainRemaining(index + 1); break; }
          } else if ((await context.page.url()) === 'about:blank') {
            await context.page.goto(platformURL(platform, context.draft.url) ? context.draft.url : reviewFor[platform]);
          }
          if (!await control(state)) { retainRemaining(index); break; }
          await context.page.cdp('Page.bringToFront', {});
          continue;
        }
        if (context.locked || context.draft.submission_started || context.draft.published) {
          const value = context.draft.published
            ? {state:'published', message:'已发布。', url:context.draft.url}
            : {state:'uncertain', message:'已经提交过，请先到平台核对结果。', url:context.draft.url};
          report(platform, value);
          if (!await control(state)) { retainRemaining(index + 1); break; }
          continue;
        }
        emit({platform, state:'preparing', message:'正在上传素材并填写文案…'});
        let value = await adapters[platform].prepare(part, context);
        if (platform === 'kuaishou' && value.state === 'user_editing' && value.recovery === 'kuaishou_fresh_upload'
            && !blocksWorkspace(value) && !context.freshUpload) {
          if (!await control(state)) { retainRemaining(index); break; }
          if (await cancelled(data.cancel_file)) { report(platform, {state:'cancelled', message:'已取消，原草稿已保留。'}); continue; }
          const fresh = await separateKuaishouUpload(task, state, data, context, save);
          if (fresh) {
            context = fresh;
            if (!await control(state)) { retainRemaining(index); break; }
            if (await cancelled(data.cancel_file)) { report(platform, {state:'cancelled', message:'已取消，原草稿已保留。'}); continue; }
            emit({platform, state:'preparing', message:'已保留快手旧稿，正在独立页面上传本次视频…'});
            delete part.resume_legacy_cover;
            value = await adapters[platform].prepare(part, context);
          }
        }
        if (needsUser(value)) {
          report(platform, value);
          if (blocksWorkspace(value)) { stopForWorkspace(index + 1, value, platform); break; }
          if (!await control(state)) { retainRemaining(index + 1); break; }
          continue;
        }
        if (!await control(state)) { report(platform, paused()); retainRemaining(index + 1); break; }
        if (value.state === 'ready' && intent === 'publish') {
          if (await cancelled(data.cancel_file)) value = {state:'cancelled', message:'已取消发布，草稿已保存。'};
          else {
            emit({platform, state:'publishing', message:'正在提交发布…'});
            value = await adapters[platform].publish(part, context);
          }
        }
        report(platform, value);
        if (blocksWorkspace(value)) { stopForWorkspace(index + 1, value, platform); break; }
        if (!await control(state)) { retainRemaining(index + 1); break; }
      } catch (error) {
        const started = context?.draft?.submission_started;
        const value = {state:started ? 'uncertain' : 'error',
          message:started ? '发布结果待核对，请打开平台查看。' : (error.message || '平台暂时无法操作，请重试。')};
        report(platform, value);
        manual ||= needsUser(error);
        if (blocksWorkspace(value) || blocksWorkspace(error)) { stopForWorkspace(index + 1, error, platform); break; }
        if (!await control(state)) { retainRemaining(index + 1); break; }
      }
    }
  } catch (error) {
    manual ||= needsUser({message:error.message});
    for (const platform of data.platforms) if (!result.platforms[platform]) {
      report(platform, {state:'error', message:error.message || '任务中断，可以重试。'});
    }
  } finally {
    try {
      // Preserve live, unfinished editors through transient errors and retries.
      // Historical revisions without a tab must not keep completed work open.
      let liveDrafts = state.drafts;
      try {
        const targets = new Set((await task.tabs()).map(tab => tab.targetId));
        liveDrafts = Object.fromEntries(Object.entries(state.drafts).filter(([,draft]) => targets.has(draft.target)));
      } catch { /* Lost observation must preserve pending work. */ }
      manual ||= hasPendingDrafts(liveDrafts);
      result.workspace = await complete(task, state, {
        mode: manual ? 'handoff' : 'close',
        reason: manual ? handoffReason() : undefined,
      }) || {state:manual ? 'waiting_user' : 'closed'};
    } catch {
      result.workspace = {state:'cleanup_pending', message:'结果已保存，任务 Space 尚未关闭。'};
    }
    emit({workspace:result.workspace});
  }
  return result;
}

export async function runCleanup(data, {cleanup = cleanupTaskWorkspace} = {}) {
  if (!data || data.action !== 'cleanup' || data.confirm_publish !== false
      || !path.isAbsolute(data.workspace_file || '') || typeof data.draft_key !== 'string' || !data.draft_key) {
    throw new Error('空间清理请求无效。');
  }
  return {platforms:{}, workspace:await cleanup(data)};
}

if (globalThis.xPicksPublishRequest) {
  try {
    const filename = globalThis.xPicksPublishRequest;
    if (!path.isAbsolute(filename) || (await stat(filename)).size > 120000) throw new Error('本机发布请求无效。');
    const request = JSON.parse(await readFile(filename, 'utf8'));
    const result = request.action === 'cleanup' ? await runCleanup(request) : await runPublish(request);
    console.log('PUBLISH_RESULT ' + JSON.stringify(result));
  } catch (error) {
    console.log('PUBLISH_RESULT ' + JSON.stringify({error:error.message || '无法打开发布工作区。'}));
    process.exitCode = 1;
  }
}
