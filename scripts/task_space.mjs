import {readFile, rename, writeFile} from 'node:fs/promises';
import {createHash, randomUUID} from 'node:crypto';
import path from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';

async function readWorkspace(filename) {
  try {
    const record = JSON.parse(await readFile(filename, 'utf8'));
    if (!record || typeof record !== 'object' || Array.isArray(record)) throw new Error('任务工作区记录已损坏，已保留浏览器现场。');
    return record;
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    if (error instanceof SyntaxError) throw new Error('任务工作区记录已损坏，已保留浏览器现场。');
    throw error;
  }
}

export async function saveSourceWorkspace(filename, state) {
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
  await writeFile(filename + '.tmp', JSON.stringify(state.record), 'utf8');
  await rename(filename + '.tmp', filename);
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

export async function finishTaskWorkspace(task, state, {mode = 'close', reason = ''} = {}) {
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
      state.phase = 'closed'; state.reason = null;
      await saveTaskWorkspace(state.filename, state);
      return publicWorkspace('closed');
    }
    const entry = matchingEntry(entries, item);
    if (!entry) return publicWorkspace('cleanup_pending', '任务工作区已变化，请在浏览器中检查。');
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
  const state = stateFrom(data, record, key, item);
  state.id = entry.id;
  try {
    // Never claim, take over, or create during recovery; only resume the recorded owned Space.
    const task = await taskSpace(entry.id);
    await saveTaskWorkspace(data.workspace_file, state);
    return await finishTaskWorkspace(task, state);
  } catch {
    return publicWorkspace('cleanup_pending', '临时工作区暂时无法关闭，可稍后清理。');
  }
}
