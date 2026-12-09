const localHost = /^(127\.0\.0\.1|localhost|\[::1\])$/.test(location.hostname);
const endpoint = new URL('/api/publish', localHost ? location.origin : 'http://127.0.0.1:18741');
const storeKey = 'x-picks-publisher-v1';
const names = {x: 'X', xhs: '小红书'};
const running = new Set(['queued', 'running']);
const platformBusy = new Set(['queued', 'preparing', 'publishing']);
const stateNames = {queued: '等待中', preparing: '准备素材', ready: '草稿就绪', publishing: '发布中',
  published: '已发布', login: '需要登录', user_editing: '草稿待处理', error: '未完成',
  uncertain: '需要核对', cancelled: '已取消'};
const models = new Map();
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
let preferences = ['x', 'xhs'];
let stored = {};
try {
  const value = JSON.parse(localStorage.getItem(storeKey));
  if (value && typeof value === 'object') {
    stored = value.records && typeof value.records === 'object' ? value.records : {};
    if (Array.isArray(value.selection) && value.selection.length && value.selection.every(key => names[key])) {
      preferences = [...new Set(value.selection)];
    }
  }
} catch {}

function keyFor(edition, event) { return edition + '/' + event; }
function usableCopy(value) {
  return value && typeof value.x?.body === 'string' && typeof value.xhs?.title === 'string'
    && typeof value.xhs?.body === 'string' && Array.isArray(value.xhs?.tags)
    && value.xhs.tags.every(tag => typeof tag === 'string');
}
function clone(value) { return JSON.parse(JSON.stringify(value)); }
function active(model) {
  return running.has(model.job?.state) || model.job?.workspace?.state === 'running'
    || Object.values(model.job?.platforms || {}).some(value => platformBusy.has(value.state));
}
function workspaceNotice(model) {
  const workspace = model.job?.workspace;
  if (workspace?.state === 'waiting_user') return workspace.message || '待你在任务 Space 中处理。';
  if (workspace?.state === 'cleanup_pending') return workspace.message || '临时 Space 清理未完成，任务结果已保留。';
  if (active(model)) return '正在独立 Space 中处理，完成后自动关闭。';
  if (workspace?.state === 'closed' && model.job?.state === 'ready') return '草稿已保存，可直接发布。';
  return '';
}
function persist(model) {
  stored[model.key] = {event: model.entry.id, title: model.entry.title, edition: model.edition,
    copy: model.copy, edited: model.edited, selected: model.selected, job: model.job, tab: model.tab};
  const keys = Object.keys(stored);
  for (const key of keys.slice(0, Math.max(0, keys.length - 80))) {
    if (!active({job: stored[key]?.job})) delete stored[key];
  }
  try { localStorage.setItem(storeKey, JSON.stringify({selection: preferences, records: stored})); } catch {}
}
function makeModel(entry, edition) {
  const key = keyFor(edition, entry.id);
  if (models.has(key)) {
    const model = models.get(key);
    model.entry = entry;
    return model;
  }
  const saved = stored[key];
  const selected = saved?.selected?.filter?.(platform => names[platform]) || preferences;
  const model = {key, entry, edition, selected: selected.length ? selected : ['x', 'xhs'],
    copy: usableCopy(saved?.copy) ? clone(saved.copy) : null, edited: Boolean(saved?.edited),
    job: saved?.job?.event === entry.id && saved.job.edition === edition ? saved.job : null,
    tab: names[saved?.tab] ? saved.tab : 'xhs', views: new Set(), loaded: false,
    pending: false, message: '', disconnected: false, timer: 0, revision: 0, failures: 0, requested: false};
  models.set(key, model);
  return model;
}
function setText(node, value) { if (node.textContent !== value) node.textContent = value; }
function safeURL(value) {
  try {
    const url = new URL(value);
    const host = url.hostname.replace(/^www\./, '');
    return url.protocol === 'https:' && (['x.com', 'twitter.com', 'xiaohongshu.com'].includes(host)
      || host.endsWith('.xiaohongshu.com')) ? url.href : null;
  } catch { return null; }
}
function draw(model) {
  for (const view of model.views) {
    if (!view.detail.isConnected) continue;
    view.render();
  }
}
function schedule(model, delay = 2500) {
  clearTimeout(model.timer);
  if (!document.hidden && (active(model) || model.recover)) {
    model.timer = setTimeout(() => fetchState(model), delay);
  }
}
function applyReport(model, report, submitted = false) {
  const previous = model.job;
  if (usableCopy(report.copy) && (!model.copy || !model.edited)) model.copy = clone(report.copy);
  const job = report.job === null ? null : (report.job || (report.id && report.platforms ? report : undefined));
  if (job !== undefined) {
    if (job && (job.event !== model.entry.id || job.edition !== model.edition)) throw new Error('任务与当前选题不一致。');
    model.job = job;
  }
  model.loaded = true;
  model.disconnected = false;
  model.recover = false;
  model.failures = 0;
  model.message = '';
  if (model.job?.id && submitted) model.submittedCopy = JSON.stringify(model.copy);
  persist(model);
  draw(model);
  schedule(model);
  if (previous && active({job: previous}) && model.job && !active(model) && model.job.intent === 'publish') {
    const states = Object.entries(model.job.platforms).map(([key, value]) => names[key] + ' ' + (stateNames[value.state] || '待核对')).join(' · ');
    model.notify?.(states);
  }
}
async function request(model, payload) {
  const url = new URL(endpoint);
  const options = {cache: 'no-store', credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(18000)};
  if (payload) {
    options.method = 'POST';
    options.headers = {'Content-Type': 'application/json', 'X-X-Picks-Action': 'publish'};
    options.body = JSON.stringify(payload);
  } else {
    url.searchParams.set('edition', model.edition);
    url.searchParams.set('event', model.entry.id);
    if (model.job?.id) url.searchParams.set('job_id', model.job.id);
  }
  const response = await fetch(url, options);
  let result;
  try { result = await response.json(); } catch { throw new Error('本机发布服务暂时不可用。'); }
  if (!response.ok) {
    const error = new Error(typeof result.message === 'string' ? result.message : '本机发布服务暂时不可用。');
    error.confirmed = response.status < 500;
    throw error;
  }
  return result;
}
async function fetchState(model) {
  clearTimeout(model.timer);
  if (model.pending) { schedule(model); return; }
  const revision = ++model.revision;
  model.loading = !model.loaded;
  draw(model);
  try {
    const report = await request(model);
    if (revision !== model.revision) return;
    applyReport(model, report);
  } catch (error) {
    if (revision !== model.revision) return;
    model.disconnected = true;
    model.message = active(model) || model.recover
      ? '暂时连不上本机。任务可能仍在继续，先检查进度。'
      : '连接本机发布服务后，即可自动上传和发布。';
    model.failures++;
    schedule(model, Math.min(15000, 3000 * model.failures));
  } finally {
    if (revision === model.revision) {
      model.loading = false;
      draw(model);
    }
  }
}
function selectedWork(model) {
  return model.selected.filter(key => !['published', 'uncertain'].includes(model.job?.platforms?.[key]?.state));
}
async function submit(model, view, action, platforms = selectedWork(model)) {
  if (model.pending || !platforms.length || !model.copy) return;
  model.pending = true;
  model.revision++;
  clearTimeout(model.timer);
  model.message = '';
  draw(model);
  const payload = {action, edition: model.edition, event: model.entry.id, platforms, copy: clone(model.copy),
    source_nonce: view.markSource('publish:' + model.key)};
  if (model.job?.id) payload.job_id = model.job.id;
  try {
    const report = await request(model, payload);
    applyReport(model, report, true);
  } catch (error) {
    model.disconnected = !error.confirmed;
    model.recover = !error.confirmed;
    model.message = error.confirmed ? error.message : '请求结果暂时未确认，请先检查进度，避免重复发布。';
  } finally {
    model.pending = false;
    persist(model);
    draw(model);
    schedule(model);
  }
}
function changeCopy(model, platform, field, value) {
  if (!model.copy) return;
  model.copy[platform][field] = value;
  model.edited = true;
  persist(model);
  draw(model);
}
function invalidCopy(model) {
  if (!model.copy) return '正在读取文案…';
  for (const key of selectedWork(model)) {
    const copy = model.copy[key];
    if (!copy.body.trim()) return names[key] + ' 正文不能为空。';
    if (key === 'xhs' && !copy.title.trim()) return '请填写小红书标题。';
    if (key === 'xhs' && copy.title.length > 20) return '小红书标题需控制在 20 字以内。';
    if (key === 'xhs' && copy.tags.length > 5) return '小红书话题最多 5 个。';
    if (key === 'xhs' && copy.tags.some(tag => tag.length > 20 || !/^[\p{L}\p{N}_-]+$/u.test(tag))) return '话题名称使用 20 字以内的文字、数字或下划线。';
    const rendered = key === 'xhs' ? copy.body + (copy.tags.length ? '\n\n' + copy.tags.map(tag => '#' + tag).join(' ') : '') : copy.body;
    if (key === 'xhs' && rendered.length > 1000) return '小红书正文和话题合计需控制在 1,000 字以内。';
    if (key === 'x' && Array.from(copy.body).length > 2500) return 'X 正文过长，请先精简文案。';
  }
  return '';
}
function firstTab(model) {
  if (!model.selected.includes(model.tab)) model.tab = model.selected[0];
  return model.tab;
}
function updateField(field, value) {
  if (field.value !== value && document.activeElement !== field) field.value = value;
}
function platformRow(platform) {
  const row = document.createElement('div');
  row.className = 'publish-result';
  const heading = document.createElement('div');
  heading.className = 'publish-result-heading';
  const name = document.createElement('strong');
  name.textContent = names[platform];
  const status = document.createElement('span');
  status.className = 'publish-result-state';
  heading.append(name, status);
  const message = document.createElement('p');
  const controls = document.createElement('div');
  controls.className = 'publish-result-controls';
  const open = document.createElement('button');
  open.type = 'button';
  open.className = 'secondary';
  const retry = document.createElement('button');
  retry.type = 'button';
  retry.className = 'secondary';
  retry.textContent = '重试';
  const link = document.createElement('a');
  link.className = 'publish-result-link';
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  link.textContent = '查看帖子 ↗';
  controls.append(open, retry, link);
  row.append(heading, message, controls);
  return {row, status, message, open, retry, link};
}
export function mountPublisher(detail, entry, options) {
  const model = makeModel(entry, options.edition);
  model.notify = options.inform;
  const query = selector => detail.querySelector(selector);
  const opener = query('.publish-open');
  const label = query('.publish-open-label');
  const panel = query('.publish-panel');
  const notice = query('.publish-notice');
  const results = query('.publish-results');
  const main = query('.publish-submit');
  const prepare = query('.publish-prepare');
  const cancel = query('.publish-cancel');
  const check = query('.publish-check');
  const local = query('.publish-local');
  const copyButton = query('.publish-copy');
  const legacy = query('.publish-legacy');
  const fields = {x: {body: query('[data-copy="x-body"]')},
    xhs: {title: query('[data-copy="xhs-title"]'), body: query('[data-copy="xhs-body"]'), tags: query('[data-copy="xhs-tags"]')}};
  const rows = {x: platformRow('x'), xhs: platformRow('xhs')};
  results.replaceChildren(...Object.values(rows).map(item => item.row));
  panel.id = 'publish-' + entry.id;
  opener.setAttribute('aria-controls', panel.id);
  local.href = 'http://127.0.0.1:18741/?pick=' + encodeURIComponent(entry.id);
  const media = entry.media;
  const kind = media?.preview_video || media?.type === 'video' ? '视频' : media ? '图片' : '纯文字';
  setText(query('.publish-media'), kind + (media ? ' · 自动附上当前素材' : ''));
  const view = {detail, markSource: options.markSource, render() {
    const busy = active(model);
    const unavailable = !model.loaded || model.disconnected || model.recover;
    const selected = selectedWork(model);
    const locked = model.pending || busy;
    const tab = firstTab(model);
    const allDone = model.selected.every(key => model.job?.platforms?.[key]?.state === 'published');
    const hasUncertain = model.selected.some(key => model.job?.platforms?.[key]?.state === 'uncertain');
    setText(label, busy ? '处理进度' : model.job?.state === 'ready' ? '继续发布' : model.job ? '发布结果' : '发布');
    opener.dataset.state = busy ? 'running' : model.job?.state || 'idle';
    for (const target of detail.querySelectorAll('.publish-target')) {
      const key = target.dataset.platform;
      target.checked = model.selected.includes(key);
      target.disabled = locked;
    }
    for (const button of detail.querySelectorAll('.publish-tab')) {
      const key = button.dataset.platform;
      button.hidden = !model.selected.includes(key);
      button.setAttribute('aria-selected', String(tab === key));
      button.tabIndex = tab === key ? 0 : -1;
    }
    query('.publish-tabs').hidden = model.selected.length < 2;
    for (const [key, values] of Object.entries(fields)) {
      query('[data-editor="' + key + '"]').hidden = tab !== key;
      for (const [field, node] of Object.entries(values)) {
        const value = model.copy?.[key]?.[field];
        updateField(node, field === 'tags' ? (value || []).map(tag => '#' + tag.replace(/^#/, '')).join(' ') : value || '');
        node.disabled = locked || !model.copy || ['published', 'uncertain'].includes(model.job?.platforms?.[key]?.state);
      }
    }
    const titleLength = (model.copy?.xhs?.title || '').length;
    setText(query('.publish-title-count'), titleLength + '/20');
    query('.publish-title-count').dataset.over = String(titleLength > 20);
    const invalid = invalidCopy(model);
    setText(notice, model.message || (model.loading ? '正在读取文案与发布进度…' : invalid || workspaceNotice(model)));
    notice.hidden = !notice.textContent;
    notice.dataset.error = String(Boolean(model.disconnected || invalid && model.copy));
    check.hidden = !model.disconnected && !model.recover && model.job?.workspace?.state !== 'cleanup_pending';
    check.disabled = model.pending || model.loading;
    local.hidden = !model.disconnected || localHost;
    legacy.hidden = !model.disconnected;
    copyButton.disabled = !model.copy;
    main.disabled = locked || unavailable || Boolean(invalid) || !selected.length;
    main.textContent = model.pending ? '正在提交…' : busy ? '正在处理…' : allDone ? '已发布'
      : '发布到 ' + selected.map(key => names[key]).join(' 和 ');
    if (hasUncertain && !selected.length && !allDone) main.textContent = '请先核对平台结果';
    prepare.disabled = locked || unavailable || Boolean(invalid) || !selected.length;
    prepare.hidden = allDone || hasUncertain && !selected.length;
    cancel.hidden = !busy || !Object.values(model.job?.platforms || {}).some(report => platformBusy.has(report.state));
    cancel.disabled = model.pending || !model.job?.id;
    results.hidden = !model.job;
    for (const [key, row] of Object.entries(rows)) {
      const report = model.job?.platforms?.[key];
      row.row.hidden = !report;
      if (!report) continue;
      row.row.dataset.state = report.state;
      setText(row.status, stateNames[report.state] || '待核对');
      setText(row.message, report.message || '');
      row.message.hidden = !row.message.textContent;
      row.retry.hidden = !report.can_retry || ['published', 'uncertain'].includes(report.state);
      row.retry.disabled = locked || unavailable;
      setText(row.retry, report.intent === 'prepare' ? '重试备稿' : report.intent === 'publish' ? '重试发布' : '重试');
      row.open.hidden = !['ready', 'login', 'user_editing', 'uncertain'].includes(report.state);
      row.open.disabled = model.pending || busy;
      setText(row.open, report.state === 'login' ? '去登录' : report.state === 'uncertain' ? '去核对' : '在平台查看');
      const url = safeURL(report.url);
      row.link.hidden = report.state !== 'published' || !url;
      if (url) row.link.href = url;
    }
  }};
  model.views.add(view);
  queueMicrotask(() => {
    for (const item of models.values()) for (const prior of item.views) {
      if (!prior.detail.isConnected) item.views.delete(prior);
    }
    draw(model);
  });
  for (const tab of detail.querySelectorAll('.publish-tab')) {
    const editor = query('[data-editor="' + tab.dataset.platform + '"]');
    tab.id = panel.id + '-tab-' + tab.dataset.platform;
    editor.id = panel.id + '-editor-' + tab.dataset.platform;
    tab.setAttribute('aria-controls', editor.id);
    editor.setAttribute('aria-labelledby', tab.id);
  }
  let panelEffect;
  function toggle(open) {
    panelEffect?.cancel();
    panel.hidden = !open;
    opener.setAttribute('aria-expanded', String(open));
    if (!open) { opener.focus({preventScroll: true}); return; }
    if (!reducedMotion.matches) {
      const style = getComputedStyle(document.documentElement);
      panelEffect = panel.animate([{opacity: .7, transform: 'translateY(-4px)'}, {opacity: 1, transform: 'none'}],
        {duration: parseFloat(style.getPropertyValue('--motion-fast')) || 145,
         easing: style.getPropertyValue('--ease-out').trim() || 'ease-out'});
    }
    view.render();
    if (!model.requested || model.disconnected || model.recover || model.job) {
      model.requested = true;
      fetchState(model);
    }
  }
  opener.addEventListener('click', () => toggle(panel.hidden));
  query('.publish-close').addEventListener('click', () => toggle(false));
  panel.addEventListener('keydown', event => {
    if (event.key === 'Escape') { event.preventDefault(); toggle(false); }
  });
  for (const target of detail.querySelectorAll('.publish-target')) {
    target.addEventListener('change', () => {
      const selected = [...detail.querySelectorAll('.publish-target:checked')].map(node => node.dataset.platform);
      if (!selected.length) { target.checked = true; return; }
      model.selected = selected;
      preferences = [...selected];
      firstTab(model);
      persist(model);
      view.render();
    });
  }
  const tabs = [...detail.querySelectorAll('.publish-tab')];
  for (const button of tabs) {
    button.addEventListener('click', () => { model.tab = button.dataset.platform; persist(model); view.render(); });
    button.addEventListener('keydown', event => {
      if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
      event.preventDefault();
      const enabled = tabs.filter(tab => !tab.hidden);
      let next = event.key === 'Home' ? 0 : event.key === 'End' ? enabled.length - 1
        : (enabled.indexOf(button) + (event.key === 'ArrowRight' ? 1 : -1) + enabled.length) % enabled.length;
      enabled[next]?.click(); enabled[next]?.focus();
    });
  }
  for (const [platform, values] of Object.entries(fields)) for (const [field, node] of Object.entries(values)) {
    node.addEventListener('input', () => changeCopy(model, platform, field, field === 'tags'
      ? [...new Set(node.value.split(/[\s#＃,，]+/u).map(value => value.trim()).filter(Boolean))] : node.value));
  }
  main.addEventListener('click', () => submit(model, view, 'publish'));
  prepare.addEventListener('click', () => submit(model, view, 'prepare'));
  cancel.addEventListener('click', () => submit(model, view, 'cancel',
    Object.keys(model.job?.platforms || {}).filter(key => model.job.platforms[key].state !== 'published')));
  check.addEventListener('click', () => fetchState(model));
  for (const [key, row] of Object.entries(rows)) {
    row.open.addEventListener('click', () => submit(model, view, 'open', [key]));
    row.retry.addEventListener('click', () => submit(model, view, 'retry', [key]));
  }
  copyButton.addEventListener('click', async () => {
    const key = firstTab(model);
    const copy = model.copy?.[key];
    if (!copy) return;
    const text = key === 'x' ? copy.body : [copy.title, copy.body,
      copy.tags.map(tag => '#' + tag).join(' ')].filter(Boolean).join('\n\n');
    if (await options.copyBody(text)) {
      setText(copyButton, '已复制');
      setTimeout(() => { if (copyButton.isConnected) setText(copyButton, '复制'); }, 1600);
    } else options.inform('无法访问剪贴板，可以直接选择并复制文案。');
  });
  view.render();
  if (active(model)) fetchState(model);
}
document.addEventListener('visibilitychange', () => {
  for (const model of models.values()) {
    if (document.hidden) clearTimeout(model.timer);
    else if (active(model) || model.recover) fetchState(model);
  }
});
for (const value of Object.values(stored)) {
  if (!value || !active({job: value.job}) || typeof value.event !== 'string' || typeof value.edition !== 'string') continue;
  const model = makeModel({id: value.event, title: value.title || ''}, value.edition);
  fetchState(model);
}
