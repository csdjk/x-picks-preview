import {feedbackURL} from "./feedback.js";

const scopeLabels = {game: '游戏与开发', ai: 'AI', github: 'GitHub'};
const mediaLabels = {image: '图片', video: '视频', gif: 'GIF', text: '纯文本'};
const stateLabels = {skipped: '已跳过', posted: '已发'};
const timezone = 'Asia/Shanghai';
const dateFormatter = new Intl.DateTimeFormat('zh-CN', {timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit'});
const clockFormatter = new Intl.DateTimeFormat('zh-CN', {timeZone: timezone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23'});
const mobile = matchMedia('(max-width: 640px)');
const storageKey = 'x-picks-user-state-v1';
const get = (id) => document.getElementById(id);

let entries = [];
let scope = 'all';
let selectedId;
let visible = [];
let shownId;
let feedbackTimer;
let listScroll = 0;
let flags = {};
let batchLoaded = false;
let batchDate;
try {
  flags = JSON.parse(localStorage.getItem(storageKey)) || {};
} catch {}

function dayKey(date) {
  const parts = dateFormatter.formatToParts(date);
  return ['year', 'month', 'day'].map((type) => parts.find((part) => part.type === type).value).join('-');
}

function inform(message) {
  clearTimeout(feedbackTimer);
  get('toast').hidden = false;
  get('toast').textContent = message;
  feedbackTimer = setTimeout(() => { get('toast').hidden = true; }, 4800);
}

function flagFor(id) {
  return Object.hasOwn(flags, id) ? flags[id] : {};
}

function saveFlag(id, patch) {
  flags = {...flags, [id]: {...flagFor(id), ...patch}};
  try {
    localStorage.setItem(storageKey, JSON.stringify(flags));
    return true;
  } catch {
    inform('此浏览器无法保存状态，本页内仍可使用。');
    return false;
  }
}

function empty(message, buttonLabel, action) {
  const box = document.createElement('div');
  box.className = 'empty';
  const caption = document.createElement('p');
  caption.textContent = message;
  box.append(caption);
  if (buttonLabel) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'secondary';
    button.textContent = buttonLabel;
    button.addEventListener('click', action);
    box.append(button);
  }
  return box;
}

function clearFilters() {
  get('query').value = '';
  get('media-filter').value = 'all';
  get('state-filter').value = 'all';
  changeScope('all');
}

function changeScope(nextScope) {
  scope = nextScope;
  for (const option of get('scopes').querySelectorAll('button')) {
    option.setAttribute('aria-pressed', String(option.dataset.scope === scope));
  }
  render();
}

function matchesState(entry, value) {
  const flags = flagFor(entry.id);
  if (value === 'all') return true;
  if (value === 'saved') return Boolean(flags.saved);
  if (value === 'todo') return !flags.status;
  return flags.status === value;
}

function shortBody(entry) {
  return entry.url && entry.body.endsWith('\n' + entry.url)
    ? entry.body.slice(0, -(entry.url.length + 1)).trimEnd()
    : entry.body;
}

function sourcesFor(entry) {
  return entry.sources || (entry.url ? [{label: entry.original ? '主参考资料' : '官方来源', url: entry.url}] : []);
}

function card(entry) {
  const node = get('card-template').content.firstElementChild.cloneNode(true);
  const marker = node.querySelector('.card-icon');
  const labels = flagFor(entry.id);
  marker.textContent = mediaLabels[entry.media?.type || 'text'];
  if (entry.media?.type === 'image') {
    const thumb = document.createElement('img');
    thumb.src = entry.media.path;
    thumb.alt = '';
    thumb.loading = 'lazy';
    marker.replaceChildren(thumb);
    thumb.addEventListener('error', () => { marker.textContent = '图片'; }, {once: true});
  }
  node.dataset.entry = entry.id;
  const opener = node.querySelector('.card-open');
  const primary = sourcesFor(entry)[0];
  const source = node.querySelector('.card-source');
  if (primary) {
    source.href = primary.url;
    source.textContent = primary.label + ' ↗';
    source.title = new URL(primary.url).hostname;
  } else {
    source.hidden = true;
  }
  for (const vote of node.querySelectorAll('.vote')) {
    vote.href = feedbackURL(entry, batchDate, Number(vote.dataset.value));
    vote.title = vote.getAttribute('aria-label') + '，在 GitHub 确认';
  }
  opener.setAttribute('aria-current', String(entry.id === selectedId));
  node.querySelector('.topic').textContent = scopeLabels[entry.scope] + ' · ' + mediaLabels[entry.media?.type || 'text'];
  node.querySelector('.card-state').textContent = [labels.saved ? '已收藏' : '', stateLabels[labels.status] || ''].filter(Boolean).join(' · ');
  node.querySelector('.card-title').textContent = entry.title;
  node.querySelector('.card-desc').textContent = shortBody(entry).split('\n')[0];
  opener.addEventListener('click', () => {
    selectedId = entry.id;
    if (mobile.matches) {
      listScroll = window.scrollY;
      get('workbench').classList.add('show-detail');
    }
    render();
    if (mobile.matches) {
      requestAnimationFrame(() => {
        get('preview').querySelector('h2')?.focus({preventScroll: true});
        window.scrollTo(0, 0);
      });
    }
  });
  return node;
}

function restoreList(restoreFocus = true) {
  get('workbench').classList.remove('show-detail');
  if (restoreFocus && mobile.matches) {
    requestAnimationFrame(() => {
      const match = [...get('list').querySelectorAll('[data-entry]')].find((node) => node.dataset.entry === selectedId)?.querySelector('.card-open');
      (match || get('query')).focus({preventScroll: true});
      window.scrollTo(0, listScroll);
    });
  }
}

async function copyBody(body) {
  try {
    await navigator.clipboard.writeText(body);
    return true;
  } catch {
    const field = document.createElement('textarea');
    field.value = body;
    field.setAttribute('readonly', '');
    field.style.cssText = 'position:fixed;left:0;top:0;opacity:0';
    const previous = document.activeElement;
    document.body.append(field);
    field.select();
    field.setSelectionRange(0, field.value.length);
    let copied = false;
    try { copied = document.execCommand('copy'); } catch {}
    field.remove();
    previous?.focus({preventScroll: true});
    return copied;
  }
}

function renderPreview(entry) {
  const area = get('preview');
  if (!entry) {
    area.replaceChildren(empty('选择一条选题查看详情。'));
    shownId = undefined;
    return;
  }
  if (shownId === entry.id) {
    updateActions(area, entry);
    return;
  }
  shownId = entry.id;
  const detail = get('detail-template').content.firstElementChild.cloneNode(true);
  const query = (selector) => detail.querySelector(selector);
  query('.back').addEventListener('click', () => restoreList());
  query('.detail-title').textContent = entry.title;
  query('.detail-topic').textContent = entry.topic;
  query('.detail-format').textContent = mediaLabels[entry.media?.type || 'text'];
  query('.body-text').textContent = shortBody(entry);
  if (entry.url) {
    const official = query('.official');
    official.href = entry.url;
    official.textContent = entry.url;
  } else {
    query('.official').hidden = true;
  }
  const references = sourcesFor(entry);
  if (!references.length) {
    query('.details-sources').hidden = true;
  } else {
    for (const reference of references) {
      const item = document.createElement('li');
      const link = document.createElement('a');
      link.href = reference.url;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      link.textContent = reference.label + ' · ' + new URL(reference.url).hostname + ' ↗';
      item.append(link);
      query('.details-sources ul').append(item);
    }
  }
  const compose = query('.compose');
  compose.href = 'https://x.com/intent/tweet?' + new URLSearchParams({text: entry.body});
  if (entry.media) {
    const attachment = entry.media;
    const view = query('.media-view');
    const media = document.createElement(attachment.type === 'video' ? 'video' : 'img');
    if (attachment.type === 'video') {
      media.controls = true;
      media.preload = 'metadata';
      media.playsInline = true;
      media.setAttribute('aria-label', entry.title + '的视频预览');
    } else {
      media.alt = entry.title + '的素材预览';
    }
    media.addEventListener('error', () => {
      const caption = document.createElement('p');
      caption.textContent = '素材暂时无法预览，可尝试下载原附件。';
      view.replaceChildren(caption);
    });
    media.src = attachment.path;
    view.append(media);
    view.hidden = false;
    const download = query('.download');
    download.href = attachment.path;
    download.download = attachment.filename;
    query('.media-source').href = attachment.source;
    query('.media-actions').hidden = false;
    compose.addEventListener('click', () => {
      download.click();
      inform('已请求下载附件。若浏览器拦截，可点「下载原附件」。');
    });
  }
  query('.handoff').textContent = entry.media
    ? '正文将预填到 X。请把下载的附件添加到编辑器，再手动发布。'
    : '正文将预填到 X，由你检查并手动发布。';
  query('.copy').addEventListener('click', async () => {
    if (await copyBody(entry.body)) {
      inform('已复制完整文案');
    } else {
      inform('无法访问剪贴板，请在此页选择并复制文案。');
    }
  });
  query('.star').addEventListener('click', () => {
    const saved = !flagFor(entry.id).saved;
    if (saveFlag(entry.id, {saved})) inform(saved ? '已收藏' : '已取消收藏');
    render();
  });
  for (const [selector, value, text] of [['.skip', 'skipped', '已跳过'], ['.post-state', 'posted', '已标记为已发']]) {
    query(selector).addEventListener('click', () => {
      const status = flagFor(entry.id).status === value ? '' : value;
      if (saveFlag(entry.id, {status})) inform(status ? text : '已恢复为待看');
      render();
    });
  }
  updateActions(detail, entry);
  area.replaceChildren(detail);
}

function updateActions(root, entry) {
  const {saved, status} = flagFor(entry.id);
  const star = root.querySelector('.star');
  star.textContent = saved ? '★ 已收藏' : '☆ 收藏';
  star.setAttribute('aria-pressed', String(Boolean(saved)));
  const skip = root.querySelector('.skip');
  skip.textContent = status === 'skipped' ? '撤销跳过' : '跳过';
  skip.setAttribute('aria-pressed', String(status === 'skipped'));
  const mark = root.querySelector('.post-state');
  mark.textContent = status === 'posted' ? '撤销已发标记' : '标记已发';
  mark.setAttribute('aria-pressed', String(status === 'posted'));
}

function render() {
  if (!batchLoaded) return;
  const search = get('query').value.trim().toLowerCase();
  const media = get('media-filter').value;
  const state = get('state-filter').value;
  visible = entries.filter((entry) => {
    const haystack = [entry.title, entry.topic, entry.body].join('\n').toLowerCase();
    return (scope === 'all' || entry.scope === scope)
      && (media === 'all' || (entry.media?.type || 'text') === media)
      && matchesState(entry, state) && (!search || haystack.includes(search));
  });
  if (!visible.some((entry) => entry.id === selectedId)) {
    selectedId = visible[0]?.id;
    restoreList();
  }
  get('count').textContent = visible.length + ' 条';
  if (visible.length) {
    get('list').replaceChildren(...visible.map(card));
  } else if (entries.length) {
    get('list').replaceChildren(empty('当前筛选没有匹配的选题。', '清除筛选', clearFilters));
  } else {
    get('list').replaceChildren(empty('这期暂时没有达标选题。'));
  }
  renderPreview(visible.find((entry) => entry.id === selectedId));
}

async function load() {
  try {
    const response = await fetch('data/latest.json', {cache: 'no-cache'});
    if (!response.ok) throw new Error('选题数据不可用');
    const batch = await response.json();
    if (![1, 2].includes(batch.version) || !Array.isArray(batch.items)) throw new Error('选题数据格式不正确');
    const updated = new Date(batch.updated_at);
    const isToday = batch.date === dayKey(new Date());
    get('title').textContent = isToday ? '今日精选' : '最近一期精选';
    get('edition-date').dateTime = batch.date;
    get('edition-date').textContent = batch.date.replaceAll('-', ' / ');
    get('update').textContent = '北京时间 ' + clockFormatter.format(updated) + ' 更新'
      + (isToday ? '' : ' · 今日尚无新一期');
    entries = batch.items;
    batchLoaded = true;
    batchDate = batch.date;
    render();
  } catch {
    get('update').textContent = '暂时无法读取选题。';
    get('list').replaceChildren(empty('请重试加载最近成功部署的选题。', '重新加载', load));
  }
}

get('scopes').addEventListener('click', (event) => {
  const tab = event.target.closest('button[data-scope]');
  if (tab) changeScope(tab.dataset.scope);
});
get('query').addEventListener('input', render);
get('media-filter').addEventListener('change', render);
get('state-filter').addEventListener('change', render);
mobile.addEventListener('change', () => restoreList(false));
load();
