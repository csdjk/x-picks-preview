import fs from 'node:fs/promises';
import {createHash, randomUUID} from 'node:crypto';
import path from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';

// Short-lived Windows reader / scanner handles can deny an otherwise valid rename.
// Never remove the previous durable record to make room for the replacement.
const transientErrors = new Set(['EPERM', 'EACCES', 'EBUSY', 'EAGAIN', 'ETXTBSY']);
async function retrySharingViolation(operation) {
  for (let attempt = 0;; attempt++) {
    try { return await operation(); }
    catch (error) {
      if (attempt >= 5 || !transientErrors.has(error.code)) throw error;
      await sleep(20 * 2 ** attempt);
    }
  }
}

const versions = new WeakMap();
const digest = text => text === null ? null : createHash('sha256').update(text).digest('hex');
async function readSnapshot(filename) {
  try { return await fs.readFile(filename, 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

async function readWorkspace(filename) {
  const text = await retrySharingViolation(() => readSnapshot(filename));
  let record;
  try { record = text === null ? {} : JSON.parse(text); }
  catch { throw new Error('任务工作区记录已损坏，已保留浏览器现场。'); }
  if (!record || typeof record !== 'object' || Array.isArray(record)) throw new Error('任务工作区记录已损坏，已保留浏览器现场。');
  versions.set(record, digest(text));
  return record;
}

async function removeTemporary(filename) {
  await retrySharingViolation(() => fs.unlink(filename)).catch(() => {});
}

async function replaceWorkspace(filename, record, text) {
  if (!versions.has(record)) versions.set(record, digest(await retrySharingViolation(() => readSnapshot(filename))));
  const expected = versions.get(record);
  const temp = await retrySharingViolation(async () => {
    const name = filename + '.' + randomUUID() + '.tmp';
    const file = await fs.open(name, 'wx');
    try {
      try { await file.writeFile(text, 'utf8'); await file.sync(); }
      finally { await file.close(); }
      return name;
    } catch (error) { await removeTemporary(name); throw error; }
  });
  try {
    await retrySharingViolation(async () => {
      // A newer worker may have persisted a submission lock while this one waited.
      if (digest(await readSnapshot(filename)) !== expected) throw new Error('任务工作区记录已更新，已停止写入旧状态。');
      await fs.rename(temp, filename);
    });
    versions.set(record, digest(text));
  } catch (error) { await removeTemporary(temp); throw error; }
}

// Serialize overlapping checkpoints in this process, taking each snapshot at call time.
const saves = new Map();
async function persistWorkspace(filename, record) {
  const text = JSON.stringify(record);
  const previous = saves.get(filename) || Promise.resolve();
  const write = previous.catch(() => {}).then(() => replaceWorkspace(filename, record, text));
  saves.set(filename, write);
  try { await write; }
  finally { if (saves.get(filename) === write) saves.delete(filename); }
}

export async function saveSourceWorkspace(filename, state) {
  // The bridge serializes writes. Legacy dedicated-space records stay untouched.
  const record = state.record;
  record.sourceSpaces = { ...record.sourceSpaces, [state.id]: { profileId: state.profileId, drafts: state.drafts } };
  await persistWorkspace(filename, record);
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

export async function openSourceWorkspace(data) {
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


const OWNER = 'x-picks-task-space-v1';
const humanControl = entry => /user|inactive|unassigned/i.test(String(entry?.ownership || ''));

function taskKey(data) {
  if (!path.isAbsolute(data?.workspace_file || '') || typeof data.draft_key !== 'string'
      || !data.draft_key || data.draft_key.length > 500) throw new Error('缺少本机任务工作区记录。');
  return createHash('sha256').update(data.draft_key).digest('hex');
}

function taskRecord(record, key) {
  const item = record.taskSpaces?.[key];
  return item?.owner === OWNER && item.key === key && typeof item.name === 'string'
    && item.name.startsWith('选题任务 ') && item.drafts && typeof item.drafts === 'object' && !Array.isArray(item.drafts) ? item : null;
}

function matchingEntry(entries, item) {
  const matches = entries.filter(entry => item.id != null ? String(entry.id) === String(item.id) : entry.name === item.name);
  if (matches.length !== 1) return null;
  const entry = matches[0];
  if (entry.name !== item.name || String(entry.id) === String(item.sourceId)
    || item.profileId && entry.profileId !== item.profileId) return null;
  return entry;
}

function migratedLocks(record, prefix) {
  const result = {};
  for (const source of Object.values(record.sourceSpaces || {})) {
    for (const [key, draft] of Object.entries(source?.drafts || {})) {
      if ((key === prefix || key.startsWith(prefix + '/')) && (draft.submission_started || draft.published)) {
        result[key] = {...draft, target: undefined, ready: false};
      }
    }
  }
  return result;
}

function publicWorkspace(state, message) {
  return message ? {state, message} : {state};
}

const progressFlags = ['ready', 'submission_started', 'text_written', 'upload_started', 'upload_failed',
  'media_ready', 'media_recorded', 'metadata_seeded', 'title_done', 'body_done', 'source_done', 'cover_done',
  'cover_in_progress', 'operation_pending', 'pending_operation', 'cover_operation', 'ready_at'];
const platformDrafts = ['xhs', 'douyin', 'kuaishou', 'bilibili', 'channels'];

function hasMediaEvidence(value) {
  if (typeof value === 'string') {
    const text = value.trim();
    if (!text) return false;
    if (/^[\[{]/.test(text)) {
      try { return hasMediaEvidence(JSON.parse(text)); } catch {}
    }
    return true;
  }
  if (Array.isArray(value)) return value.some(hasMediaEvidence);
  if (value && typeof value === 'object') return Object.values(value).some(hasMediaEvidence);
  return value === true || typeof value === 'number' && value > 0;
}

function recordedProgress(record) {
  if (!record || typeof record !== 'object') return false;
  if (progressFlags.some(key => Boolean(record[key])) || Number(record.tags_done) > 0) return true;
  if (['expected_text', 'last_title', 'last_text'].some(key => typeof record[key] === 'string' && record[key].trim())) return true;
  if (hasMediaEvidence(record.media_signature)) return true;
  const last = record.last;
  return Boolean(last && (['title', 'text', 'source'].some(key => typeof last[key] === 'string' && last[key].trim())
    || last.tags?.length || hasMediaEvidence(last.mediaSignature)));
}

// A request hash or target reservation alone is not a draft. Once an edit/upload
// began, keep the original page until its receipt is known, including after errors.
export function hasPendingDrafts(drafts) {
  if (!drafts || typeof drafts !== 'object' || Array.isArray(drafts)) return false;
  return Object.values(drafts).some(draft => draft && typeof draft === 'object' && !draft.published
    && (recordedProgress(draft) || platformDrafts.some(key => recordedProgress(draft[key]))
      || draft.resumeDraft && hasPendingDrafts({resume: draft.resumeDraft})));
}

async function hasLivePendingDrafts(task, drafts) {
  if (!hasPendingDrafts(drafts)) return false;
  try {
    const tabs = await task.tabs();
    if (!Array.isArray(tabs)) return true;
    const targets = new Set(tabs.map(tab => tab.targetId).filter(Boolean));
    return hasPendingDrafts(Object.fromEntries(Object.entries(drafts)
      .filter(([, draft]) => draft?.target && targets.has(draft.target))));
  } catch {
    return true; // Unable to inspect the original editor is not evidence it is gone.
  }
}

function protectedRecovery(item) {
  if (item.phase === 'running') return publicWorkspace('cleanup_pending', '投稿任务仍在执行，已保留当前页面。');
  if (item.phase === 'waiting_user') return publicWorkspace('waiting_user', item.reason || '草稿仍待处理，已保留当前页面。');
  return null;
}

export async function saveTaskWorkspace(filename, state) {
  if (state.kind !== 'task' || filename !== state.filename || state.key !== taskKey({workspace_file: filename, draft_key: state.draftKey})) {
    throw new Error('任务工作区归属不匹配。');
  }
  const item = {
    owner: OWNER, key: state.key, id: state.id, name: state.name,
    sourceId: state.sourceId, profileId: state.profileId, phase: state.phase, drafts: state.drafts,
    updated_at: Date.now(), ...(state.reason ? {reason: state.reason} : {}),
  };
  state.record.taskSpaces = {...state.record.taskSpaces, [state.key]: item};
  await persistWorkspace(filename, state.record);
}

function stateFrom(data, record, key, item) {
  return {kind: 'task', filename: data.workspace_file, draftKey: data.draft_key, key,
    id: item.id, name: item.name, sourceId: item.sourceId, profileId: item.profileId, phase: item.phase,
    reason: item.reason, drafts: item.drafts, record};
}

export async function openTaskWorkspace(data) {
  const key = taskKey(data);
  // Verify the existing click/URL/DOM binding, then immediately return the original Space.
  // Uploads and editing happen only in the separately owned task Space below.
  const source = await openSourceWorkspace(data);
  await source.task.handOff();
  const record = source.state.record;
  const previous = taskRecord(record, key);
  if (previous?.profileId && previous.profileId !== source.state.profileId) {
    throw new Error('任务账号与发起发布的浏览器账号不一致，请回到原账号继续。');
  }
  const entries = await listTaskSpaces();
  let state, task;
  if (previous && previous.phase !== 'closed') {
    const entry = matchingEntry(entries, previous);
    const hasId = previous.id != null && entries.some(item => String(item.id) === String(previous.id));
    const hasName = entries.some(item => item.name === previous.name);
    if (!entry && (hasId || hasName)) throw new Error('上次任务工作区的归属已变化，请先检查该工作区。');
    if (entry && String(entry.id) !== String(source.state.id)) {
      if (entry.profileId !== source.state.profileId) throw new Error('任务账号与发起发布的浏览器账号不一致，请回到原账号继续。');
      state = stateFrom(data, record, key, previous);
      // A fresh action from the verified source authorizes continuing this task's manual step.
      if (entry.ownership === 'user') task = await claimTaskSpace(entry.id);
      else if (entry.ownership === 'agentDelegatedToUser') task = await takeOverTaskSpace(entry.id);
      else if (/inactive|unassigned/i.test(String(entry.ownership))) throw new Error('任务工作区已停用，请先处理后重试。');
      else if (entry.ownership === 'agent') task = await taskSpace(entry.id);
      else throw new Error('任务工作区暂时不由系统控制，请先处理后重试。');
      state.id = entry.id;
      state.profileId = source.state.profileId;
    }
  }
  if (!task) {
    const item = {
      id: null, name: '选题任务 ' + key.slice(0, 10) + '-' + randomUUID().slice(0, 8),
      sourceId: source.state.id, profileId: source.state.profileId, phase: 'creating',
      drafts: {...migratedLocks(record, data.draft_key), ...(previous?.drafts || {})},
    };
    state = stateFrom(data, record, key, item);
    // Persist the unique name first, so a crash between creation and its receipt is recoverable.
    await saveTaskWorkspace(data.workspace_file, state);
    // Bind to the verified source account, never the foreground profile of an unrelated task.
    task = await taskSpace(state.name, {profileId: state.profileId});
    state.id = task.spaceId;
  }
  state.sourceId = source.state.id;
  state.phase = 'running';
  state.reason = null;
  try {
    await saveTaskWorkspace(data.workspace_file, state);
  } catch (error) {
    try { await task.handOff(); } catch {}
    throw error;
  }
  return {task, state};
}

export async function hasTaskControl(state) {
  if (state?.kind !== 'task') return false;
  try {
    if (state.key !== taskKey({workspace_file: state.filename, draft_key: state.draftKey})) return false;
    const item = taskRecord(state.record, state.key);
    if (!item || item.id !== state.id || item.name !== state.name) return false;
    const entry = matchingEntry(await listTaskSpaces(), item);
    return Boolean(entry && entry.ownership === 'agent');
  } catch {
    return false;
  }
}

async function checkRecoveryVersion(state, expected) {
  if (!expected) return null;
  try {
    const record = await readWorkspace(state.filename);
    const current = taskRecord(record, state.key);
    if (!current || ['id', 'name', 'profileId', 'key', 'sourceId'].some(key => current[key] !== expected[key])) {
      return publicWorkspace('cleanup_pending', '任务工作区已变化，已保留当前页面。');
    }
    const protectedState = protectedRecovery(current);
    if (protectedState) return protectedState;
    if (current.updated_at !== expected.updated_at || current.phase !== expected.phase) {
      return publicWorkspace('cleanup_pending', '任务进度已更新，已保留当前页面。');
    }
    return null;
  } catch {
    return publicWorkspace('cleanup_pending', '任务进度暂时无法核对，已保留当前页面。');
  }
}

export async function finishTaskWorkspace(task, state, {mode = 'close', reason = '', expectedRecovery = null} = {}) {
  if (!['close', 'handoff'].includes(mode) || state?.kind !== 'task' || task.spaceId !== state.id) {
    return publicWorkspace('cleanup_pending', '任务工作区归属不明，已保留现场。');
  }
  try {
    const item = taskRecord(state.record, state.key);
    if (!item || item.id !== state.id || item.name !== state.name || String(state.sourceId) === String(state.id)) {
      return publicWorkspace('cleanup_pending', '任务工作区归属不明，已保留现场。');
    }
    const entries = await listTaskSpaces();
    if (!entries.some(entry => String(entry.id) === String(state.id))) {
      const changed = await checkRecoveryVersion(state, expectedRecovery);
      if (changed) return changed;
      state.phase = 'closed'; state.reason = null;
      await saveTaskWorkspace(state.filename, state);
      return publicWorkspace('closed');
    }
    const entry = matchingEntry(entries, item);
    if (!entry) return publicWorkspace('cleanup_pending', '任务工作区已变化，请在浏览器中检查。');
    if (mode === 'close' && await hasLivePendingDrafts(task, state.drafts)) {
      mode = 'handoff';
      reason ||= '草稿尚未确认发布，已保留原页面，可继续投稿或核对结果。';
    }
    // The browser reads above may yield to a newer publish invocation. Check the
    // recovery version immediately before the first state write or control call.
    const changed = await checkRecoveryVersion(state, expectedRecovery);
    if (changed) return changed;
    if (mode === 'handoff') {
      if (entry.ownership !== 'agent' && !humanControl(entry)) {
        state.phase = 'cleanup_pending'; state.reason = '工作区暂不由系统控制，已保留现场。';
        await saveTaskWorkspace(state.filename, state);
        return publicWorkspace('cleanup_pending', state.reason);
      }
      state.phase = 'waiting_user'; state.reason = reason || '需要继续查看或处理。';
      await saveTaskWorkspace(state.filename, state);
      if (entry.ownership === 'agent') await task.handOff();
      return publicWorkspace('waiting_user', state.reason);
    }
    if (entry.ownership !== 'agent') {
      state.phase = 'waiting_user'; state.reason = '工作区正由你操作，处理完成后可继续任务。';
      await saveTaskWorkspace(state.filename, state);
      return publicWorkspace('waiting_user', state.reason);
    }
    state.phase = 'closing'; state.reason = null;
    // Drafts and submission locks must survive the browser surface being closed.
    await saveTaskWorkspace(state.filename, state);
    await task.finish({keep: []});
    // finish can resolve before the browser's Space index catches up. Observe the
    // metadata until removal is confirmed; a briefly retained entry is not a user tab.
    const closeDeadline = Date.now() + 2500;
    let remaining;
    do {
      remaining = (await listTaskSpaces()).find(entry => String(entry.id) === String(state.id));
      if (!remaining || Date.now() >= closeDeadline) break;
      await sleep(Math.min(160, Math.max(1, closeDeadline - Date.now())));
    } while (true);
    if (!remaining) {
      state.phase = 'closed'; state.reason = null;
    } else if (remaining.name === state.name && humanControl(remaining)) {
      state.phase = 'waiting_user';
      state.reason = '工作区仍在浏览器中，已保留供你继续处理。';
    } else {
      state.phase = 'cleanup_pending';
      state.reason = '任务结果已保存，尚未确认临时工作区关闭，可稍后清理。';
    }
    await saveTaskWorkspace(state.filename, state);
    return publicWorkspace(state.phase, state.reason);
  } catch (error) {
    state.phase = 'cleanup_pending';
    state.reason = '任务结果已保存，临时工作区尚未关闭，可稍后清理。';
    try { await saveTaskWorkspace(state.filename, state); } catch {}
    return publicWorkspace('cleanup_pending', state.reason);
  }
}

export async function cleanupTaskWorkspace(data) {
  let key, record;
  try {
    key = taskKey(data);
    record = await readWorkspace(data.workspace_file);
  } catch {
    return publicWorkspace('cleanup_pending', '任务工作区记录无法核对，已保留现场。');
  }
  const item = taskRecord(record, key);
  if (!item) return record.taskSpaces?.[key]
    ? publicWorkspace('cleanup_pending', '任务工作区归属无法核对，已保留现场。') : publicWorkspace('closed');
  let entries;
  try { entries = await listTaskSpaces(); }
  catch { return publicWorkspace('cleanup_pending', '浏览器暂时无法连接，工作区将在恢复后清理。'); }
  const hasId = item.id != null && entries.some(entry => String(entry.id) === String(item.id));
  const hasName = entries.some(entry => entry.name === item.name);
  if (!hasId && !hasName) {
    const state = stateFrom(data, record, key, item);
    state.phase = 'closed'; state.reason = null;
    await saveTaskWorkspace(data.workspace_file, state);
    return publicWorkspace('closed');
  }
  const entry = matchingEntry(entries, item);
  if (!entry) return publicWorkspace('cleanup_pending', '任务工作区归属已变化，已保留现场。');
  if (entry.ownership !== 'agent') return publicWorkspace(humanControl(entry) ? 'waiting_user' : 'cleanup_pending', '工作区暂不由系统控制，已保留现场。');
  const protectedState = protectedRecovery(item);
  if (protectedState) return protectedState;
  try {
    // Never claim, take over, or create during recovery. A delayed cleanup must
    // not interrupt a newer resume/publish action or overwrite its checkpoints.
    const task = await taskSpace(entry.id);
    const latestRecord = await readWorkspace(data.workspace_file);
    const latest = taskRecord(latestRecord, key);
    if (!latest || latest.id !== item.id || latest.name !== item.name || latest.profileId !== item.profileId) {
      return publicWorkspace('cleanup_pending', '任务工作区已变化，已保留当前页面。');
    }
    const protectedLatest = protectedRecovery(latest);
    if (protectedLatest) return protectedLatest;
    if (latest.updated_at !== item.updated_at || latest.phase !== item.phase) {
      return publicWorkspace('cleanup_pending', '任务进度已更新，已保留当前页面。');
    }
    const state = stateFrom(data, latestRecord, key, latest);
    state.id = entry.id;
    if (latest.id !== entry.id) await saveTaskWorkspace(data.workspace_file, state);
    const expectedRecovery = {...state.record.taskSpaces[key]};
    return await finishTaskWorkspace(task, state, {expectedRecovery});
  } catch {
    return publicWorkspace('cleanup_pending', '临时工作区暂时无法关闭，可稍后清理。');
  }
}
