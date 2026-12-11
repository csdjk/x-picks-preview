import {mountComments} from "./comments.js?v=5";
import {mountAnalytics} from "./analytics.js?v=4";
import {feedbackURL, removeURL} from "./feedback.js?v=5";
import {mountPublisher, withoutSourceLinks} from "./publisher.js?v=7";
import {mountXImport, mountAttachments} from "./x-import.js?v=2";
import {mountBatchHistory, historicalBatch, historyURL} from "./selection-history.js?v=2";
import {mountGenerationPrompt} from "./generation-prompt.js?v=1";
import {publications, publicationFor, refreshPublications, subscribePublications,
  rememberManualPublication, forgetManualPublication, historyEntry, historyConnection, safePublicationURL} from "./publication-history.js?v=2";

const scopeLabels = {game: '游戏与开发', ai: 'AI', github: 'GitHub'};
const mediaLabels = {image: '图片', video: '视频', gif: 'GIF', text: '纯文本'};
const stateLabels = {skipped: '已跳过', posted: '已发送', partial: '部分发送'};
const platformNames = {x: 'X', xhs: '小红书', douyin: '抖音', kuaishou: '快手', bilibili: 'B 站', channels: '视频号'};
const timezone = 'Asia/Shanghai';
const dateFormatter = new Intl.DateTimeFormat('zh-CN', {timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit'});
const clockFormatter = new Intl.DateTimeFormat('zh-CN', {timeZone: timezone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23'});
const mobile = matchMedia('(max-width: 800px)');
const storageKey = 'x-picks-user-state-v1';
const get = (id) => document.getElementById(id);

let entries = [];
let scope = 'all';
let collection = 'pending';
let linkedImport = '';
let retainedEntry;
let shownEntry;
let refreshingHistory = false;
let selectedId;
let visible = [];
let shownId;
let feedbackTimer;
let undoAction;
let loading = false;
let watchedRemoval;
let removalTimer;
let searchFrame = 0;
let listScroll = 0;
let listTop;
let stateCandidates = [];
let flags = {};
let unsavedFlags = {};
let batchLoaded = false;
let batchDate;
let batchEdition;
let batchId = '';
let latestEdition = '';
let loadRevision = 0;
let loadController;
let removedEvents = new Set();
let shareRequest;
let previewAutoplay;
let detailRequested = false;
let navigationRevision = 0;
let automaticBack = false;
const searchIndex = new Map();
const cards = new Map();
const cardEntries = new Map();
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
const motionByNode = new Map();
const onScreenCards = new Set();
const cardVisibility = new IntersectionObserver(records => {
  for (const record of records) {
    if (record.isIntersecting && record.target.isConnected) onScreenCards.add(record.target);
    else onScreenCards.delete(record.target);
  }
});
const mediaSizes = JSON.parse(document.getElementById('media-sizes')?.textContent || '{}');

function reveal(node, offset = 0, speed = 'fast', axis = 'Y') {
  if (!node?.animate || reducedMotion.matches) return;
  motionByNode.get(node)?.cancel();
  const style = getComputedStyle(document.documentElement);
  const duration = parseFloat(style.getPropertyValue('--motion-' + speed));
  if (!duration) return;
  const effect = node.animate([
    {opacity: offset ? .82 : .65, transform: 'translate' + axis + '(' + offset + 'px)'},
    {opacity: 1, transform: 'none'}
  ], {duration, easing: style.getPropertyValue('--ease-out').trim() || 'ease-out'});
  motionByNode.set(node, effect);
  function release() { if (motionByNode.get(node) === effect) motionByNode.delete(node); }
  effect.onfinish = release;
  effect.oncancel = release;
}
reducedMotion.addEventListener('change', () => {
  if (reducedMotion.matches) for (const effect of motionByNode.values()) effect.cancel();
  for (const entry of entries) {
    if (entry.media?.type !== 'gif') continue;
    if (cards.has(entry.id)) setThumbnail(cards.get(entry.id), entry);
    if (shownId === entry.id) {
      shownId = undefined;
      showPreview();
    }
  }
});

function alignScope() {
  const tabs = get('scopes');
  const active = tabs.querySelector('[aria-pressed="true"]');
  if (!active?.offsetWidth) return;
  const indicator = tabs.querySelector('.scope-indicator');
  indicator.style.width = active.offsetWidth + 'px';
  indicator.style.height = active.offsetHeight + 'px';
  indicator.style.transform = 'translate(' + active.offsetLeft + 'px, ' + active.offsetTop + 'px)';
  tabs.classList.add('has-indicator');
}
new ResizeObserver(alignScope).observe(get('scopes'));
const statusTitles = {all: '全部状态', todo: '待看', saved: '收藏', skipped: '已跳过', partial: '部分发送'};

function readFlags() {
  const value = JSON.parse(localStorage.getItem(storageKey) || '{}');
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

try { flags = readFlags(); } catch {}

function dayKey(date) {
  const parts = dateFormatter.formatToParts(date);
  return ['year', 'month', 'day'].map((type) => parts.find((part) => part.type === type).value).join('-');
}

function hideToast() {
  clearTimeout(feedbackTimer);
  undoAction = undefined;
  const toast = get('toast');
  toast.removeAttribute('data-open');
  toast.inert = true;
  toast.hidden = true;
}
function scheduleToast() {
  clearTimeout(feedbackTimer);
  const toast = get('toast');
  if (!toast.matches(':hover, :focus-within')) {
    feedbackTimer = setTimeout(hideToast, undoAction ? 7500 : 3200);
  }
}
function inform(message, undo) {
  const toast = get('toast');
  undoAction = undo;
  toast.querySelector('.toast-message').textContent = message;
  toast.querySelector('.toast-undo').hidden = !undo;
  toast.inert = false;
  toast.hidden = false;
  toast.dataset.open = 'true';
  scheduleToast();
}
get('toast').addEventListener('pointerenter', () => clearTimeout(feedbackTimer));
get('toast').addEventListener('focusin', () => clearTimeout(feedbackTimer));
get('toast').addEventListener('pointerleave', scheduleToast);
get('toast').addEventListener('focusout', () => queueMicrotask(scheduleToast));
get('toast').querySelector('.toast-undo').addEventListener('click', () => {
  const undo = undoAction;
  hideToast();
  undo?.();
});

function flagFor(id) {
  const value = Object.hasOwn(flags, id) && flags[id];
  return value && typeof value === 'object' ? value : {};
}

function syncFlags() {
  const stored = readFlags();
  for (const [id, patch] of Object.entries(unsavedFlags)) {
    stored[id] = {...stored[id], ...patch};
  }
  flags = stored;
}
function saveFlag(id, patch) {
  try { syncFlags(); } catch {}
  flags = {...flags, [id]: {...flagFor(id), ...patch}};
  try {
    localStorage.setItem(storageKey, JSON.stringify(flags));
    unsavedFlags = {};
    return true;
  } catch {
    unsavedFlags[id] = {...unsavedFlags[id], ...patch};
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
  get('query').focus({preventScroll: true});
}

function changeScope(nextScope) {
  navigationRevision++;
  retainedEntry = undefined;
  scope = nextScope;
  render();
}

function categoryLabel(entry) {
  const repo = entry.repository;
  if (!repo) return scopeLabels[entry.scope];
  if (entry.scope === 'github') {
    return repo.domain ? 'GitHub 专题 · ' + scopeLabels[repo.domain] : 'GitHub 专题';
  }
  return scopeLabels[entry.scope] + ' · GitHub 项目仓库';
}

const broadTopics = new Set(['github', 'ai', '游戏', '游戏与开发', '游戏设计', '游戏开发', '游戏图形', '游戏美术', '独立游戏']);

function detailTopic(topic) {
  // A spaced slash separates categories. Keep terms such as I/O or AI/ML intact.
  const parts = (topic || '').trim().split(/\s+[/／](?:\s+|$)/u);
  while (parts.length && broadTopics.has(parts[0].toLowerCase())) parts.shift();
  return parts.join(' / ').trim();
}

function statusFor(id) {
  const record = publicationFor(id);
  if (record?.completed) return 'posted';
  if (record?.has_success) return 'partial';
  const status = flagFor(id).status;
  return status === 'posted' && record?.publish_targets?.length ? '' : status;
}

function completed(entry) { return statusFor(entry.id) === 'posted'; }

function sentEntries() {
  return publications().filter(record => record.has_success || record.manual).map(historyEntry);
}

function pendingEntries() {
  if (batchId) return entries;
  const available = new Map(entries.map(entry => [entry.id, entry]));
  for (const record of publications()) {
    if (record.publish_targets?.length && !record.completed && !available.has(record.event)) {
      const entry = historyEntry(record);
      available.set(entry.id, entry);
    }
  }
  return [...available.values()].filter(entry => !completed(entry));
}

function contextFor(entry) {
  const job = xImports.jobFor(entry);
  if (job) return {edition: job.edition, date:job.edition.slice(0,10), imported:true};
  if (entries.includes(entry)) return {edition: batchEdition, date: batchDate, selectionHistory: Boolean(batchId)};
  const record = publicationFor(entry.id);
  return {edition: record?.edition || batchEdition, date: record?.edition?.slice(0, 10) || batchDate, history: true};
}

function matchesState(entry, value) {
  if (value === 'all') return true;
  if (value === 'saved') return Boolean(flagFor(entry.id).saved);
  const status = statusFor(entry.id);
  if (value === 'todo') return !status;
  return status === value;
}

function changeCollection(next) {
  if (!['pending', 'sent', 'imports'].includes(next) || next === collection) return;
  navigationRevision++;
  linkedImport = '';
  if (next === 'imports') void xImports.refresh();
  retainedEntry = undefined;
  collection = next;
  selectedId = undefined;
  detailRequested = false;
  get('state-filter').value = 'all';
  render();
  if (next === 'sent') refreshPublications();
}

function publicationTime(value) {
  if (!Number.isFinite(value) || value <= 0) return '时间未记录';
  const date = new Date(value * 1000);
  return dateFormatter.format(date) + ' ' + clockFormatter.format(date);
}

function renderPublicationSummary(detail, entry) {
  const panel = detail.querySelector('.publication-summary');
  if (!panel) return;
  const record = publicationFor(entry.id);
  panel.hidden = !(record?.has_success || record?.manual);
  if (panel.hidden) return;
  const signature = collection + JSON.stringify(record);
  if (panel.dataset.record === signature) return;
  const expanded = new Set([...panel.querySelectorAll('details[open]')].map(node => node.dataset.platform));
  panel.dataset.record = signature;
  const title = document.createElement('h3');
  title.textContent = record.has_success ? (record.completed ? '已发送' : '部分发送') : '手动标记已发送';
  const fragment = document.createDocumentFragment();
  fragment.append(title);
  const names = new Set([...(record.publish_targets || []),
    ...Object.keys(record.platforms || {}).filter(key => record.platforms[key].state === 'published')]);
  const labels = {queued: '等待中', preparing: '准备素材', ready: '草稿就绪', publishing: '发布中',
    published: '已发送', error: '失败', uncertain: '待核对', login: '需登录', cancelled: '已取消', user_editing: '等待处理'};
  for (const name of names) {
    if (!platformNames[name]) continue;
    const result = record.platforms?.[name] || {};
    const row = document.createElement('div');
    row.className = 'publication-receipt';
    row.dataset.state = result.state || 'queued';
    const head = document.createElement('div');
    head.className = 'receipt-head';
    const label = document.createElement('strong');
    label.textContent = platformNames[name];
    const state = document.createElement('span');
    state.className = 'receipt-state';
    state.textContent = labels[result.state] || '待发送';
    head.append(label, state);
    if (result.state === 'published') {
      const time = document.createElement('time');
      time.textContent = publicationTime(result.published_at);
      if (Number.isFinite(result.published_at) && result.published_at > 0) time.dateTime = new Date(result.published_at * 1000).toISOString();
      head.append(time);
      const url = safePublicationURL(result.url);
      if (url) {
        const link = document.createElement('a');
        link.href = url;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        link.textContent = '查看帖子 ↗';
        head.append(link);
      }
    }
    row.append(head);
    const copy = result.copy;
    if (result.state === 'published' && copy && (copy.body || copy.title)) {
      const disclosure = document.createElement('details');
      disclosure.className = 'receipt-copy';
      disclosure.dataset.platform = name;
      disclosure.open = expanded.has(name);
      const summary = document.createElement('summary');
      summary.textContent = '发送文案';
      const text = document.createElement('p');
      text.textContent = [copy.title, copy.body, Array.isArray(copy.tags) ? copy.tags.map(tag => '#' + String(tag).replace(/^#/, '')).join(' ') : ''].filter(Boolean).join('\n\n');
      disclosure.append(summary, text);
      row.append(disclosure);
    }
    fragment.append(row);
  }
  if (record.manual && !record.has_success) {
    const time = document.createElement('p');
    time.className = 'receipt-manual';
    time.textContent = publicationTime(record.manual_at);
    fragment.append(time);
  }
  if (record.context_available === false) {
    const missing = document.createElement('p');
    missing.className = 'receipt-manual';
    missing.textContent = '原选题内容未保存，已保留发送回执。';
    fragment.append(missing);
  }
  if (collection !== 'sent' && record.completed) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'secondary';
    button.textContent = '查看已发送';
    button.addEventListener('click', () => {
      changeCollection('sent');
      if (visible.some(item => item.id === entry.id)) openEntry(entry.id);
    });
    fragment.append(button);
  }
  panel.replaceChildren(fragment);
}

function postingBody(entry) {
  return withoutSourceLinks(entry.body, entry);
}
function shortBody(entry) {
  const body = postingBody(entry), url = entry.publish_url ?? entry.url;
  return url && body.endsWith('\n' + url)
    ? body.slice(0, -(url.length + 1)).trimEnd()
    : body;
}

function sourcesFor(entry) {
  const sources = entry.sources?.length ? [...entry.sources] : (entry.url ? [{label: entry.original ? '主参考资料' : '官方来源', url: entry.url}] : []);
  for (const url of [entry.showcase?.post, entry.media?.source]) {
    if (typeof url !== 'string' || !/^https?:\/\//i.test(url) || sources.some(source => source.url === url)) continue;
    sources.push({label: url === entry.showcase?.post ? 'X 原帖' : '素材来源', url});
  }
  return sources;
}

function projectPageLink(link, entry) {
  if (!entry.repository || entry.original) return;
  const project = [{url: entry.url}, ...sourcesFor(entry).filter(source => source.kind === 'official')]
    .find(source => source.url && !['github.com', 'x.com', 'twitter.com'].includes(
      new URL(source.url).hostname.replace(/^www\./, '')));
  if (!project) return;
  const host = new URL(project.url).hostname.replace(/^www\./, '');
  const labels = {'huggingface.co': '项目页', 'arxiv.org': '论文页'};
  const label = labels[host] || '项目官网';
  link.href = project.url;
  link.textContent = label + ' ↗';
  link.title = project.url;
  link.hidden = false;
}

function formatLabel(asset) {
  if (asset?.original_figure) return '图片 · 原创实测图';
  return asset?.preview_video ? '原帖视频' : mediaLabels[asset?.type || 'text'];
}

function showcaseSource(item) {
  const review = item.showcase;
  if (!review?.post || review.kind === 'analysis') return '';
  const handle = new URL(review.post).pathname.split('/')[1];
  const author = handle && handle !== 'i' ? '@' + handle : 'X 原帖';
  if (!Number.isSafeInteger(review.views)) return author;
  const views = review.views >= 10000
    ? (review.views / 10000).toLocaleString('zh-CN', {maximumFractionDigits: 1}) + ' 万'
    : review.views.toLocaleString('zh-CN');
  return author + ' · ' + views + ' 次浏览';
}

function setThumbnail(node, entry) {
  const marker = node.querySelector('.card-icon');
  const asset = entry.media;
  const type = asset?.type || 'text';
  marker.dataset.format = type;
  marker.classList.remove('portrait', 'video-thumb', 'unavailable');
  marker.textContent = mediaLabels[type];
  const thumbnail = asset?.poster || (type === 'image' || (type === 'gif' && !reducedMotion.matches) ? asset.path : '');
  if (thumbnail) {
    const thumb = document.createElement('img');
    thumb.alt = '';
    thumb.loading = 'lazy';
    thumb.decoding = 'async';
    const size = mediaSizes[thumbnail];
    if (size) {
      [thumb.width, thumb.height] = size;
      marker.classList.toggle('portrait', size[1] > size[0]);
    }
    thumb.addEventListener('error', () => {
      marker.classList.add('unavailable');
      marker.classList.remove('video-thumb');
      marker.textContent = mediaLabels[type];
    }, {once: true});
    if (type === 'video' || asset.preview_video) marker.classList.add('video-thumb');
    thumb.src = thumbnail;
    marker.replaceChildren(thumb);
  }
}

function card(entry) {
  const node = get('card-template').content.firstElementChild.cloneNode(true);
  setThumbnail(node, entry);
  node.dataset.entry = entry.id;
  cardEntries.set(entry.id, entry);
  const opener = node.querySelector('.card-open');
  opener.setAttribute('aria-controls', 'preview');
  opener.setAttribute('aria-description', formatLabel(entry.media));
  node.querySelector('.card-title').textContent = entry.title;
  opener.addEventListener('click', () => openEntry(entry.id));
  return node;
}

function updateCard(node, id) {
  const labels = flagFor(id);
  const record = publicationFor(id);
  const status = statusFor(id);
  const sent = record?.has_success
    ? Object.keys(record.platforms || {}).filter(key => record.platforms[key].state === 'published').map(key => platformNames[key]).filter(Boolean).join('、')
    : record?.manual ? '手动标记' : '';
  const text = [labels.saved ? '已收藏' : '', status === 'partial' ? '部分发送' : collection === 'sent' ? sent : stateLabels[status] || ''].filter(Boolean).join(' · ');
  const state = node.querySelector('.card-state');
  if (state.textContent !== text) {
    state.textContent = text;
    if (text && node.isConnected) reveal(state);
  }
  const opener = node.querySelector('.card-open');
  const current = String(id === selectedId);
  if (opener.getAttribute('aria-current') !== current) opener.setAttribute('aria-current', current);
}

function renderList(previous) {
  const list = get('list');
  const unchanged = visible.length === previous.length && visible.every((item, i) => item === previous[i]);
  if (!visible.length) {
    const hasFilters = get('query').value.trim() || scope !== 'all' || get('media-filter').value !== 'all' || get('state-filter').value !== 'all';
    const connection = historyConnection();
    const msg = hasFilters ? '没有符合当前筛选的选题。'
      : collection === 'imports' ? xImports.emptyMessage()
      : collection === 'sent' ? (connection.loading && !connection.loaded ? '正在读取发送记录…' : '还没有发送记录。')
      : entries.length ? '待发送已清空。' : '这期暂时没有选题。';
    if (list.firstElementChild?.dataset.message !== msg) {
      const historyAvailable = collection === 'pending' && sentEntries().length;
      const panel = collection === 'imports' && !hasFilters
        ? empty(msg, '导入 X 链接', () => xImports.open())
        : empty(msg, hasFilters ? '清除筛选' : historyAvailable ? '查看已发送' : '',
            hasFilters ? clearFilters : () => changeCollection('sent'));
      panel.dataset.message = msg;
      for (const node of list.children) {
        cardVisibility.unobserve(node);
        onScreenCards.delete(node);
      }
      list.replaceChildren(panel);
      reveal(panel, 4);
    }
    return;
  }
  if (!unchanged || !list.firstElementChild?.dataset.entry) {
    const positions = new Map();
    if (previous.length && !reducedMotion.matches && !get('workbench').classList.contains('show-detail')) {
      for (const node of onScreenCards) {
        if (node.parentNode === list) positions.set(node, node.getBoundingClientRect().top);
      }
    }
    const keep = new Set(visible.map(item => item.id));
    for (const node of [...list.children]) {
      if (!keep.has(node.dataset.entry)) {
        cardVisibility.unobserve(node);
        onScreenCards.delete(node);
        node.remove();
      }
    }
    let cursor = list.firstElementChild;
    for (const entry of visible) {
      let node = cards.get(entry.id);
      if (node && cardEntries.get(entry.id) !== entry) {
        const next = node.nextElementSibling;
        cardVisibility.unobserve(node);
        onScreenCards.delete(node);
        node.remove();
        if (cursor === node) cursor = next;
        cards.delete(entry.id);
        node = undefined;
      }
      if (!node) {
        node = card(entry);
        cards.set(entry.id, node);
      }
      if (node !== cursor) {
        list.insertBefore(node, cursor);
        cardVisibility.observe(node);
      }
      cursor = node.nextElementSibling;
    }
    // Read only cards actually in view. Animate the displacement, never their layout boxes.
    for (const node of positions.keys()) motionByNode.get(node)?.cancel();
    const moves = [];
    for (const [node, oldTop] of positions) {
      if (node.isConnected) moves.push([node, oldTop - node.getBoundingClientRect().top]);
    }
    for (const [node, distance] of moves) {
      if (Math.abs(distance) > 2) reveal(node, Math.max(-20, Math.min(20, distance)));
    }
  }
  for (const entry of visible) updateCard(cards.get(entry.id), entry.id);
  return !unchanged;
}

function writeRoute(push = false) {
  const url = new URL(location.href);
  const importing = collection === 'imports';
  const job = importing && detailRequested && xImports.jobFor(visible.find(entry => entry.id === selectedId));
  const values = {batch: batchId, scope, view: collection === 'pending' ? '' : collection,
    media:get('media-filter').value, state:get('state-filter').value, q:get('query').value,
    pick: !importing && detailRequested ? selectedId : '', import: importing ? linkedImport || job?.id : ''};
  for (const [key, value] of Object.entries(values)) {
    const isFilter = ['scope', 'media', 'state'].includes(key);
    if (!value || (isFilter && value === 'all')) url.searchParams.delete(key);
    else url.searchParams.set(key, value);
  }
  if (push) history.pushState({picksFromList: true}, '', url);
  else if (url.href !== location.href) history.replaceState(history.state, '', url);
}

function readRoute() {
  const params = new URLSearchParams(location.search);
  linkedImport = /^[1-9]\d{0,19}$/.test(params.get('import')) ? params.get('import') : '';
  collection = linkedImport || params.get('view') === 'imports' ? 'imports'
    : params.get('view') === 'sent' || params.get('state') === 'posted' ? 'sent' : 'pending';
  retainedEntry = undefined;
  scope = Object.hasOwn(scopeLabels, params.get('scope')) ? params.get('scope') : 'all';
  for (const [id, key] of [['media-filter', 'media'], ['state-filter', 'state']]) {
    const select = get(id);
    select.value = params.get(key) || 'all';
    if (select.selectedIndex < 0) select.value = 'all';
  }
  get('query').value = params.get('q') || '';
  selectedId = params.get('pick') || history.state?.picksFocus;
  detailRequested = collection !== 'imports' && Boolean(params.get('pick'));
  if (linkedImport) xImports.open(linkedImport);
  else if (collection === 'imports') void xImports.refresh();
}

function focusList(id, scroll, top) {
  requestAnimationFrame(() => {
    if (!mobile.matches || detailRequested) return;
    const candidate = cards.get(id);
    const card = candidate?.isConnected ? candidate : cards.get(selectedId);
    (card?.querySelector('.card-open') || get('query')).focus({preventScroll: true});
    const list = get('list');
    if (card && Number.isFinite(top)) {
      list.scrollTop += card.getBoundingClientRect().top - top;
    } else {
      list.scrollTop = scroll;
      keepSelectedVisible(card);
    }
    if (card) reveal(card, -5, 'fast', 'X');
  });
}

function closeDetail() {
  navigationRevision++;
  if (history.state?.picksFromList) {
    history.back();
    return;
  }
  detailRequested = false;
  render();
  focusList(selectedId, listScroll, listTop);
}

function releaseVideo() {
  previewAutoplay = undefined;
  const player = get('preview').querySelector('video[src]');
  if (player) {
    player.pause();
    player.removeAttribute('src');
    player.load();
  }
}

function startPreviewAutoplay() {
  if (document.hidden || reducedMotion.matches) return;
  const start = previewAutoplay;
  previewAutoplay = undefined;
  start?.();
}

function pausePreviewVideo() {
  get('preview').querySelector('video')?.pause();
}
document.addEventListener('visibilitychange', () => {
  if (document.hidden) pausePreviewVideo();
  else startPreviewAutoplay();
});
window.addEventListener('pagehide', pausePreviewVideo);

function keepSelectedVisible(row = cards.get(selectedId)) {
  const list = get('list');
  if (!row?.isConnected || list.scrollHeight <= list.clientHeight) return;
  const panel = list.getBoundingClientRect();
  const bounds = row.getBoundingClientRect();
  if (bounds.top < panel.top) list.scrollTop += bounds.top - panel.top;
  else if (bounds.bottom > panel.bottom) list.scrollTop += bounds.bottom - panel.bottom;
}

function showPreview(direction = 0) {
  get('workbench').classList.toggle('show-detail', mobile.matches && detailRequested);
  // A hidden mobile detail must not request a video or a full-size image.
  if (mobile.matches && !detailRequested) {
    shareRequest?.abort();
    releaseVideo();
    get('preview').replaceChildren();
    shownId = undefined;
    return;
  }
  renderPreview(visible.find(entry => entry.id === selectedId) || (retainedEntry?.id === selectedId ? retainedEntry : undefined), direction);
}

function openEntry(id, {revealSelection = false} = {}) {
  retainedEntry = undefined;
  navigationRevision++;
  const oldId = selectedId;
  const fromList = mobile.matches && !detailRequested;
  const direction = fromList ? 1 : Math.sign(visible.findIndex(item => item.id === id) -
    visible.findIndex(item => item.id === oldId));
  if (fromList) {
    listScroll = get('list').scrollTop;
    listTop = cards.get(id)?.getBoundingClientRect().top;
    history.replaceState({...history.state, picksFocus: id, picksScroll: listScroll, picksTop: listTop}, '');
  }
  selectedId = id;
  detailRequested = true;
  writeRoute(fromList);
  if (cards.has(oldId)) updateCard(cards.get(oldId), oldId);
  if (cards.has(id)) updateCard(cards.get(id), id);
  showPreview(direction);
  const heading = get('preview').querySelector('h2');
  if (mobile.matches) {
    heading?.focus({preventScroll: true});
    get('preview').scrollTop = 0;
  } else if (revealSelection) {
    keepSelectedVisible();
  }
}

function moveSelection(step) {
  const index = visible.findIndex(entry => entry.id === selectedId);
  const next = visible[index < 0 ? 0 : index + step];
  if (!next) return;
  openEntry(next.id, {revealSelection: true});
  if (!mobile.matches) {
    const control = get('preview').querySelector(step > 0 ? '.next' : '.previous');
    (control.disabled ? get('preview').querySelector('h2') : control).focus({preventScroll: true});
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

function showReason(detail, entry, sources) {
  const reason = entry.public_reason;
  const difference = reason?.difference?.trim();
  const takeaway = reason?.takeaway?.trim();
  const panel = detail.querySelector('.selection-reason');
  panel.hidden = !difference && !takeaway && !sources.length;
  if (panel.hidden) return;

  const explanation = panel.querySelector('.reason-difference');
  explanation.hidden = !difference;
  if (difference) explanation.textContent = (entry.original ? '原创选题。' : '') + difference;
  const takeawayLine = panel.querySelector('.reason-takeaway');
  takeawayLine.hidden = !takeaway;
  if (takeaway) takeawayLine.textContent = takeaway;
  const observed = entry.showcase;
  if (Number.isSafeInteger(observed?.views) && observed.observed_at) {
    const metric = panel.querySelector('.reason-metrics');
    const at = new Date(observed.observed_at);
    metric.textContent = 'X 原帖 ' + observed.views.toLocaleString('zh-CN') + ' 次浏览，'
      + dateFormatter.format(at) + ' ' + clockFormatter.format(at) + '（北京时间）采集。';
    metric.hidden = false;
  }

  const references = panel.querySelector('.details-sources');
  references.hidden = !sources.length;
  const byUrl = new Map();
  for (const source of sources) {
    const url = new URL(source.url).href;
    if (!byUrl.has(url)) byUrl.set(url, new Set());
    if (source.label) byUrl.get(url).add(source.label);
  }
  const list = references.querySelector('ul');
  for (const [url, labels] of byUrl) {
    const item = document.createElement('li');
    const link = document.createElement('a');
    link.href = url;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.textContent = [...labels, new URL(url).hostname].join(' · ') + ' ↗';
    item.append(link);
    list.append(item);
  }
}

function postAttachment(entry) {
  const media = entry.media;
  if (!media) return null;
  const path = media.preview_video || media.path;
  if (!path) return null;
  const filename = media.preview_video ? entry.id + '-原帖.mp4' : media.filename;
  const extension = path.split('.').pop().toLowerCase();
  const mimeTypes = {mp4: 'video/mp4', jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif'};
  return {path, filename, mime: mimeTypes[extension], video: extension === 'mp4'};
}

const picksPageTitle = document.title;
let sourceMarkerTitle;
let markerTimer;
const draftGestures = new Map();

function clearSourceMarker() {
  clearTimeout(markerTimer);
  if (sourceMarkerTitle && document.title === sourceMarkerTitle) document.title = picksPageTitle;
  sourceMarkerTitle = undefined;
  delete window.__xPicksSource;
}

function markDraftSource(key) {
  // A second click during an upload should join this tab's request, even after the title resets.
  const now = Date.now();
  for (const [id, item] of draftGestures) if (item.until <= now) draftGestures.delete(id);
  let nonce = draftGestures.get(key)?.nonce;
  if (!nonce) {
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    nonce = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
  }
  draftGestures.set(key, {nonce, until: now + 240000});
  clearTimeout(markerTimer);
  const expires = now + 60000;
  let binding = 2166136261;
  for (const ch of key) {
    binding ^= ch.codePointAt(0);
    binding = Math.imul(binding,16777619) >>> 0;
  }
  sourceMarkerTitle = 'X 每日选题 · ' + nonce + ' · ' + expires.toString(36) + ' · ' + binding.toString(16).padStart(8,'0');
  document.title = sourceMarkerTitle;
  markerTimer = setTimeout(clearSourceMarker, 60000);
  return nonce;
}
window.addEventListener('pagehide', clearSourceMarker);

function configureCompose(detail, entry, attachment, context) {
  const compose = detail.querySelector('.compose');
  const composeLabel = compose.querySelector('.compose-label');
  const web = detail.querySelector('.compose-web');
  const hint = detail.querySelector('.handoff');
  const webUrl = 'https://x.com/intent/tweet?' + new URLSearchParams({text: postingBody(entry)});
  compose.href = webUrl;
  if (!attachment) {
    hint.hidden = true;
    return;
  }
  web.href = webUrl;
  if (context.history || context.imported) {
    composeLabel.textContent = '去 X 网页版';
    hint.textContent = '素材可从下方下载。';
    return;
  }
  if (/^Win/i.test(navigator.userAgentData?.platform || navigator.platform)) {
    const nativeUrl = 'xpicks-draft://compose/' + encodeURIComponent(context.date) + '/' + encodeURIComponent(entry.id)
      + '?edition=' + encodeURIComponent(context.edition);
    compose.title = '在独立 Space 的 X 编辑器中附上' + (attachment.video ? '原片' : '附件');
    let requestedAt = -Infinity;
    let resetOpening;
    const idleLabel = composeLabel.textContent;
    compose.addEventListener('click', event => {
      if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
      if (performance.now() - requestedAt < 1200) {
        event.preventDefault();
        return;
      }
      requestedAt = performance.now();
      compose.href = nativeUrl + '&source=' + markDraftSource('draft:' + context.edition + '/' + entry.id);
      compose.removeAttribute('target');
      // The default click follows the protocol in this document. Other gestures keep the ordinary web link.
      setTimeout(() => {
        compose.href = webUrl;
        compose.target = '_blank';
      }, 0);
      web.hidden = false;
      compose.dataset.opening = 'true';
      compose.setAttribute('aria-busy', 'true');
      composeLabel.textContent = '正在打开…';
      clearTimeout(resetOpening);
      resetOpening = setTimeout(() => {
        if (!detail.isConnected) return;
        delete compose.dataset.opening;
        compose.removeAttribute('aria-busy');
        composeLabel.textContent = idleLabel;
      }, 1600);
    });
    return;
  }

  const share = detail.querySelector('.share-file');
  const shareLabel = share.querySelector('.compose-label');
  const idleLabel = shareLabel.textContent;
  const accepts = (file) => navigator.canShare?.({files: [file], text: postingBody(entry)});
  if (!attachment.mime || !navigator.share || typeof File === 'undefined' ||
      !accepts(new File([], attachment.filename, {type: attachment.mime}))) {
    composeLabel.textContent = '去 X 网页版';
    hint.textContent = '网页版需手动添加附件。';
    return;
  }
  compose.hidden = true;
  share.hidden = false;
  const cancel = detail.querySelector('.cancel-share');
  cancel.addEventListener('click', () => {
    shareRequest?.abort();
    share.focus({preventScroll: true});
  });
  let file;
  share.addEventListener('click', async () => {
    if (share.disabled) return;
    web.hidden = false;
    hint.textContent = '';
    share.disabled = true;
    share.setAttribute('aria-busy', 'true');
    try {
      if (!file) {
        shareLabel.textContent = attachment.video ? '准备视频…' : '准备附件…';
        shareRequest = new AbortController();
        cancel.hidden = false;
        const response = await fetch(attachment.path, {signal: shareRequest.signal});
        if (!response.ok) throw new Error('fetch');
        const blob = await response.blob();
        if (!share.isConnected) return;
        cancel.hidden = true;
        if (!blob.size) throw new Error('empty');
        file = new File([blob], attachment.filename, {type: attachment.mime});
        if (!accepts(file)) {
          file = undefined;
          share.hidden = true;
          web.hidden = true;
          composeLabel.textContent = '去 X 网页版';
          compose.hidden = false;
          hint.textContent = '附件无法分享，请下载后添加到网页草稿。';
          return;
        }
        if (!navigator.userActivation?.isActive) return;
      }
      shareLabel.textContent = '正在分享…';
      await navigator.share({files: [file], text: postingBody(entry)});
    } catch (error) {
      if (!share.isConnected) return;
      if (error.name !== 'AbortError') hint.textContent = '分享失败，可重试或改用网页版。';
    } finally {
      share.disabled = false;
      share.removeAttribute('aria-busy');
      shareLabel.textContent = file ? '打开分享面板' : idleLabel;
      const returnFocus = document.activeElement === cancel;
      cancel.hidden = true;
      if (returnFocus && share.isConnected) share.focus({preventScroll: true});
    }
  });
}

function renderPreview(entry, direction = 0) {
  const area = get('preview');
  if (!entry) {
    shareRequest?.abort();
    releaseVideo();
    area.scrollTop = 0;
    area.replaceChildren();
    area.hidden = true;
    shownId = undefined;
    return;
  }
  area.hidden = false;
  if (shownId === entry.id && shownEntry === entry) {
    renderPublicationSummary(area, entry);
    updateActions(area, entry);
    return;
  }
  // Passive refreshes of the same entry keep its reading position.
  // A new selection always starts at the beginning of the detail pane.
  const priorScroll = shownId === entry.id ? area.scrollTop : 0;
  shareRequest?.abort();
  releaseVideo();
  shownId = entry.id;
  shownEntry = entry;
  const detail = get('detail-template').content.firstElementChild.cloneNode(true);
  const query = (selector) => detail.querySelector(selector);
  const context = contextFor(entry);
  query('.back').addEventListener('click', closeDetail);
  query('.previous').addEventListener('click', () => moveSelection(-1));
  query('.next').addEventListener('click', () => moveSelection(1));
  query('.detail-title').textContent = entry.title;
  const topic = query('.detail-topic');
  topic.textContent = detailTopic(entry.topic);
  topic.hidden = !topic.textContent;
  const source = query('.detail-source');
  const sourceText = showcaseSource(entry);
  const references = sourcesFor(entry);
  const sourceUrl = sourceText ? entry.showcase.post : references[0]?.url;
  if (sourceUrl) {
    source.href = sourceUrl;
    source.textContent = (sourceText || references[0].label) + ' ↗';
    source.title = sourceText ? '查看 X 原帖' : new URL(sourceUrl).hostname;
    source.hidden = false;
  }
  for (const vote of detail.querySelectorAll('.vote')) {
    vote.href = feedbackURL(entry, context.date, Number(vote.dataset.value));
    vote.title = vote.getAttribute('aria-label');
  }
  projectPageLink(query('.project-page'), entry);
  if (entry.repository) {
    const {url, stars} = entry.repository;
    const link = query('.repository-link');
    const name = new URL(url).pathname.slice(1);
    const label = entry.scope === 'github' ? 'GitHub 专题仓库' : 'GitHub 项目仓库';
    link.href = url;
    link.textContent = label + ' ↗';
    link.title = name + (Number.isSafeInteger(stars) ? ' · 采集时 ' + stars.toLocaleString('zh-CN') + ' Star' : '');
    link.setAttribute('aria-label', label + ' ' + link.title);
    link.hidden = false;
  }
  const bodyText = shortBody(entry);
  query('.body-text').textContent = bodyText;
  const removal = query('.remove-pick');
  const refresh = query('.refresh-picks');
  removal.href = removeURL(entry, context.date);
  removal.addEventListener('click', () => {
    watchedRemoval = {id: entry.id, until: Date.now() + 180000};
    refresh.hidden = false;
    scheduleRemovalCheck(8000);
    inform('在 GitHub 确认后，本页会检查移除结果。');
  });
  refresh.addEventListener('click', () => load(true));
  const postingUrl = entry.publish_url ?? entry.url;
  const caption = postingBody(entry);
  if (postingUrl && caption.endsWith('\n' + postingUrl)) {
    const official = query('.official');
    official.before(caption.slice(bodyText.length, -postingUrl.length));
    official.href = postingUrl;
    official.textContent = postingUrl;
  } else {
    query('.official').hidden = true;
  }
  showReason(detail, entry, references);
  mountGenerationPrompt(query('.generation-prompt'), entry, {copy: copyBody, inform});
  const postFile = postAttachment(entry);
  configureCompose(detail, entry, postFile, context);
  mountPublisher(detail, entry, {...context, markSource: markDraftSource, inform, copyBody});
  renderPublicationSummary(detail, entry);
  query('.owner-tools').hidden = collection === 'sent' || !entries.includes(entry);
  if (context.imported) {
    query('.votes').hidden = true;
    query('.publish-local').href = 'http://127.0.0.1:18741/?import=' + xImports.jobFor(entry).id;
    mountAttachments(detail, entry);
  } else if (publicationFor(entry.id)?.context_available === false && !entries.includes(entry)) query('.publish-open').hidden = true;
  if (entry.media && postFile) {
    const attachment = entry.media;
    const view = query('.media-view');
    const videoPath = attachment.preview_video || (attachment.type === 'video' ? attachment.path : '');
    const poster = attachment.preview_video ? attachment.path : attachment.poster;
    const size = mediaSizes[poster || attachment.path];
    function updateMediaLayout(width, height) {
      if (!(width > 0 && height > 0)) return;
      if (width / height < .9) detail.dataset.mediaLayout = 'portrait';
      else delete detail.dataset.mediaLayout;
      view.style.setProperty('--poster-ratio', width + ' / ' + height);
    }
    if (size) updateMediaLayout(...size);
    const label = entry.title + '的素材预览';
    function showMedia() {
      const media = document.createElement(videoPath ? 'video' : 'img');
      if (size) [media.width, media.height] = size;
      if (videoPath) {
        media.addEventListener('loadedmetadata', () => updateMediaLayout(media.videoWidth, media.videoHeight), {once: true});
        if (poster) media.poster = poster;
        media.preload = 'none';
        media.playsInline = true;
        media.muted = true;
        media.controls = true;
        media.setAttribute('aria-label', label);
      } else {
        media.addEventListener('load', () => updateMediaLayout(media.naturalWidth, media.naturalHeight), {once: true});
        media.decoding = 'async';
        media.alt = label;
      }
      view.replaceChildren(media);
      media.addEventListener('error', () => {
        if (!media.isConnected) return;
        releaseVideo();
        const fallback = empty(videoPath ? '视频暂时无法播放。' : '图片暂时无法显示。', '重新加载', showMedia);
        fallback.className = 'media-failure';
        view.replaceChildren(fallback);
        reveal(fallback);
      }, {once: true});
      if (videoPath || (attachment.type === 'gif' && reducedMotion.matches)) {
        const play = document.createElement('button');
        play.type = 'button';
        play.className = 'play-preview';
        play.setAttribute('aria-label', '播放' + (videoPath ? '视频：' : '动图：') + entry.title);
        if (videoPath) {
          const progress = document.createElement('span');
          progress.className = 'media-progress';
          progress.setAttribute('role', 'status');
          progress.textContent = '正在加载视频…';
          progress.hidden = true;
          view.append(progress);
          let pending;
          function clearProgress() { clearTimeout(pending); progress.hidden = true; }
          function waitForVideo() {
            clearTimeout(pending);
            pending = setTimeout(() => {
              if (media.isConnected && !media.paused && !document.hidden) progress.hidden = false;
            }, 200);
          }
          function playVideo(manual = false) {
            if (!media.isConnected || document.hidden) return;
            previewAutoplay = undefined;
            play.hidden = true;
            if (!media.hasAttribute('src')) media.src = videoPath;
            if (manual) media.focus({preventScroll: true});
            waitForVideo();
            media.play().catch(() => {
              clearProgress();
              if (media.isConnected && media.paused && !media.error) play.hidden = false;
            });
          }
          media.addEventListener('play', () => {
            if (!media.isConnected || document.hidden) media.pause();
          });
          media.addEventListener('playing', () => {
            clearProgress();
            play.hidden = true;
          });
          media.addEventListener('pause', clearProgress);
          media.addEventListener('waiting', waitForVideo);
          play.addEventListener('click', () => playVideo(true));
          previewAutoplay = () => playVideo();
          requestAnimationFrame(startPreviewAutoplay);
        } else {
          media.hidden = true;
          play.addEventListener('click', () => {
            play.remove();
            media.hidden = false;
            media.src = attachment.path;
            const stop = document.createElement('button');
            stop.type = 'button';
            stop.className = 'secondary media-stop';
            stop.textContent = '收起动图';
            stop.onclick = () => { showMedia(); view.querySelector('.play-preview')?.focus({preventScroll: true}); };
            view.append(stop);
            stop.focus({preventScroll: true});
          }, {once: true});
        }
        view.append(play);
      } else {
        media.src = attachment.path;
      }
    }
    showMedia();
    view.hidden = false;
    const download = query('.download');
    download.href = postFile.path;
    download.download = postFile.filename;
    download.textContent = postFile.video ? '下载原片 ↓' : '下载附件 ↓';
    const mediaSource = query('.media-source');
    mediaSource.href = attachment.source;
    mediaSource.hidden = Boolean(sourceUrl && mediaSource.href === source.href);
    if (attachment.original_figure) mediaSource.textContent = '实测参考资料 ↗';
    if (attachment.preview_video) {
      mediaSource.textContent = '看作者原帖 ↗';
      const coverLink = query('.download-cover');
      coverLink.href = attachment.path;
      coverLink.download = attachment.filename;
      coverLink.hidden = false;
    }
    query('.media-actions').hidden = false;
  }
  let copyReset;
  const copy = query('.copy');
  const copyLabel = copy.querySelector('.copy-label') || copy;
  const copyDefault = copyLabel.textContent;
  copy.addEventListener('click', async () => {
    const copied = await copyBody(postingBody(entry));
    if (!detail.isConnected) return;
    if (copied) {
      clearTimeout(copyReset);
      copy.dataset.done = 'true';
      copyLabel.textContent = '已复制';
      copy.setAttribute('aria-label', '已复制完整文案，再次复制');
      copyReset = setTimeout(() => {
        delete copy.dataset.done;
        copyLabel.textContent = copyDefault;
        copy.removeAttribute('aria-label');
      }, 1900);
    } else {
      inform('无法访问剪贴板，请在此页选择并复制文案。');
    }
  });
  query('.star').addEventListener('click', () => {
    const saved = !flagFor(entry.id).saved;
    changeFlag(entry.id, 'saved', saved, saved ? '已收藏' : '已取消收藏', '.star');
  });
  for (const [selector, value, text] of [['.skip', 'skipped', '已跳过'], ['.post-state', 'posted', '已标记为已发']]) {
    query(selector).addEventListener('click', () => {
      if (value === 'posted' && publicationFor(entry.id)?.has_success) return;
      const status = flagFor(entry.id).status === value ? '' : value;
      changeFlag(entry.id, 'status', status, status ? text : '已恢复为待看', selector);
    });
  }
  updateActions(detail, entry);
  area.replaceChildren(detail);
  area.scrollTop = priorScroll;
  reveal(detail, direction ? direction * 8 : 3, 'view', direction ? 'X' : 'Y');
}

function changeFlag(id, key, value, message, selector) {
  const old = flagFor(id)[key] ?? (key === 'saved' ? false : '');
  const original = visible.find(item => item.id === id) || (shownEntry?.id === id ? shownEntry : undefined) || entries.find(item => item.id === id);
  const context = original ? contextFor(original) : {edition: batchEdition};
  const oldManualAt = publicationFor(id)?.manual_at ?? null;
  const restoreScroll = get('preview').scrollTop;
  const revision = navigationRevision;
  const wasDetail = detailRequested;
  const stored = saveFlag(id, {[key]: value});
  if (key === 'status') {
    if (value === 'posted' && original?.id === id) {
      rememberManualPublication(original, context.edition, Date.now() / 1000);
    } else if (old === 'posted') forgetManualPublication(id);
  }
  const entry = visible.find(item => item.id === id);
  if (entry && matchesState(entry, get('state-filter').value) && (collection === 'sent' || !completed(entry))) {
    updateCard(cards.get(id), id);
    updateActions(get('preview'), entry);
    updateStateCounts();
  } else {
    render();
  }
  const displaced = !visible.some(item => item.id === id);
  inform(stored ? message : message + '（仅本页，浏览器无法保存）', () => {
    // A newer edit in another tab takes precedence over this undo.
    try { syncFlags(); } catch {}
    if ((flagFor(id)[key] ?? (key === 'saved' ? false : '')) !== value) {
      inform('这条选题的状态已更新。');
      render();
      return;
    }
    const persisted = saveFlag(id, {[key]: old});
    if (key === 'status') {
      if (old === 'posted' && original) rememberManualPublication(original, context.edition, oldManualAt);
      else forgetManualPublication(id);
    }
    retainedEntry = undefined;
    render();
    if (navigationRevision === revision && visible.some(item => item.id === id)) {
      if (displaced && wasDetail && mobile.matches && !detailRequested) {
        openEntry(id);
      } else if (displaced) {
        selectedId = id;
        detailRequested = wasDetail;
        render();
      }
      get('preview').querySelector(selector)?.focus({preventScroll: true});
      if (displaced && wasDetail) get('preview').scrollTop = restoreScroll;
    }
    inform(persisted ? '已撤销' : '已在本页撤销');
  });
}

function updateActions(root, entry) {
  const index = visible.findIndex(item => item.id === entry.id);
  const position = root.querySelector('.position');
  const value = index < 0 ? '已发送' : (index + 1) + ' / ' + visible.length;
  if (position.textContent !== value) position.textContent = value;
  root.querySelector('.neighbors').hidden = index < 0 ? !visible.length : visible.length < 2;
  root.querySelector('.previous').disabled = index <= 0;
  root.querySelector('.next').disabled = index >= visible.length - 1;
  const {saved} = flagFor(entry.id);
  const status = statusFor(entry.id);
  const record = publicationFor(entry.id);
  const star = root.querySelector('.star');
  star.title = saved ? '取消收藏' : '收藏选题';
  const glyph = star.querySelector('.star-glyph');
  const toggled = star.getAttribute('aria-pressed') !== String(Boolean(saved));
  if (toggled) {
    glyph.textContent = saved ? '★' : '☆';
    star.querySelector('.star-label').textContent = saved ? '已收藏' : '收藏';
    star.setAttribute('aria-pressed', String(Boolean(saved)));
    if (star.isConnected) reveal(glyph, -2, 'press');
  }
  const skip = root.querySelector('.skip');
  skip.hidden = collection === 'sent' || completed(entry);
  skip.textContent = status === 'skipped' ? '已跳过' : '跳过';
  skip.title = status === 'skipped' ? '撤销跳过' : '跳过这条选题';
  skip.setAttribute('aria-pressed', String(status === 'skipped'));
  const mark = root.querySelector('.post-state');
  mark.hidden = Boolean(record?.has_success || record?.publish_targets?.length);
  mark.textContent = status === 'posted' ? '撤销手动标记' : '手动标记已发';
  mark.title = status === 'posted' ? '撤销已发标记' : '标记选题为已发';
  mark.setAttribute('aria-pressed', String(status === 'posted'));
}

function searchableText(entry) {
  const references = sourcesFor(entry).flatMap(source => [source.label, source.url]);
  return [entry.title, entry.topic, entry.body, categoryLabel(entry), formatLabel(entry.media),
    entry.url, entry.repository?.url, entry.media?.source, entry.generation_prompt?.text, entry.generation_prompt?.author, ...references].filter(Boolean).join('\n').normalize('NFKC').toLowerCase();
}

function updateStateCounts() {
  const counts = {todo: 0, saved: 0, skipped: 0, partial: 0};
  for (const entry of stateCandidates) {
    const flag = flagFor(entry.id);
    if (flag.saved) counts.saved++;
    const status = statusFor(entry.id);
    if (Object.hasOwn(counts, status)) counts[status]++;
    else if (!status) counts.todo++;
  }
  for (const option of get('state-filter').options) {
    const label = option.value === 'all' ? statusTitles.all : statusTitles[option.value] + ' · ' + counts[option.value];
    if (option.textContent !== label) option.textContent = label;
  }
}

function render({passive = false} = {}) {
  if (!batchLoaded) return;
  const terms = get('query').value.normalize('NFKC').trim().toLowerCase().split(/\s+/).filter(Boolean);
  const media = get('media-filter').value;
  const state = get('state-filter').value;
  const previous = visible;
  const previousId = selectedId;
  const mobileDetail = mobile.matches && detailRequested && get('workbench').classList.contains('show-detail');
  const focusInDetail = get('preview').contains(document.activeElement);
  const sent = sentEntries();
  const pending = pendingEntries();
  const pool = collection === 'imports' ? xImports.entries() : collection === 'sent' ? sent : pending;
  for (const entry of pool) if (!searchIndex.has(entry.id) || cardEntries.get(entry.id) !== entry) searchIndex.set(entry.id, searchableText(entry));
  const candidates = pool.filter(entry =>
    (scope === 'all' || entry.scope === scope || entry.repository?.domain === scope || (scope === 'github' && entry.repository))
      && (media === 'all' || (entry.media?.type || 'text') === media || (media === 'video' && entry.media?.preview_video))
      && terms.every(term => searchIndex.get(entry.id).includes(term)));
  visible = candidates.filter(entry => matchesState(entry, state));
  if (passive && collection === 'pending' && !visible.some(entry => entry.id === selectedId)) {
    const current = shownEntry?.id === selectedId ? shownEntry : previous.find(entry => entry.id === selectedId);
    if (current && completed(current)) retainedEntry = current;
  }
  if (!retainedEntry && mobileDetail && !visible.length && history.state?.picksFromList && !passive) {
    if (!automaticBack) { automaticBack = true; history.back(); }
    return;
  }
  stateCandidates = candidates;
  updateStateCounts();
  for (const button of get('scopes').querySelectorAll('button')) {
    button.setAttribute('aria-pressed', String(button.dataset.scope === scope));
  }
  if (!visible.some(entry => entry.id === selectedId) && !(retainedEntry && retainedEntry.id === selectedId)) {
    const oldIndex = previous.findIndex(entry => entry.id === selectedId);
    const activeIds = new Set(visible.map(entry => entry.id));
    const nearby = oldIndex < 0 ? [] : [...previous.slice(oldIndex + 1), ...previous.slice(0, oldIndex).reverse()];
    selectedId = (nearby.find(entry => activeIds.has(entry.id)) || visible[0])?.id;
    if (!selectedId || oldIndex < 0) detailRequested = false;
  }
  const filtered = Boolean(terms.length || scope !== 'all' || media !== 'all' || state !== 'all');
  get('clear-filters').hidden = !filtered || !visible.length;
  get('workspace').dataset.collection = collection;
  get('pending-label').textContent = batchId ? '本批选题' : '待发送';
  for (const button of get('collections').querySelectorAll('button')) button.setAttribute('aria-pressed', String(button.dataset.collection === collection));
  get('sent-count').textContent = sent.length || '';
  get('state-filter').hidden = collection === 'sent';
  get('query').placeholder = collection === 'imports' ? '搜索导入记录' : collection === 'sent' ? '搜索发送记录' : '搜索选题';
  const connection = historyConnection();
  const historyStatus = get('history-status');
  historyStatus.hidden = collection !== 'sent' || !connection.disconnected;
  historyStatus.querySelector('span').textContent = connection.loaded ? '本机未连接，显示已保存记录' : '连接本机后可读取发送记录';
  get('workspace').querySelector('.filters').hidden = !entries.length && !sent.length && !pool.length;
  get('list').toggleAttribute('data-long', pool.length > 40);
  const count = (filtered ? visible.length + ' / ' + pool.length : pool.length) + ' 条';
  if (get('count').textContent !== count) {
    get('count').textContent = count;
    if (previous.length) reveal(get('count'));
  }
  if (get('scopes').dataset.active !== scope) {
    get('scopes').dataset.active = scope;
    alignScope();
  }
  const rowsChanged = renderList(previous);
  writeRoute();
  showPreview();
  if (!passive && (previousId !== selectedId || rowsChanged)) keepSelectedVisible();
  if (!passive && previousId !== selectedId && (mobileDetail || focusInDetail)) {
    const target = selectedId ? get('preview').querySelector('h2') : get('list').querySelector('button');
    target?.focus({preventScroll: true});
    if (mobileDetail) get('preview').scrollTop = 0;
  }
}

function scheduleRemovalCheck(delay) {
  clearTimeout(removalTimer);
  if (!watchedRemoval || document.hidden) return;
  if (Date.now() >= watchedRemoval.until) { watchedRemoval = undefined; return; }
  removalTimer = setTimeout(() => load(true, true), delay);
}
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && watchedRemoval) scheduleRemovalCheck(350);
});

async function load(refresh = false, automatic = false, targetId = new URLSearchParams(location.search).get('batch') || '') {
  const revision = ++loadRevision;
  loadController?.abort();
  loadController = new AbortController();
  const signal = AbortSignal.any([loadController.signal, AbortSignal.timeout(20000)]);
  loading = true;
  const list = get('list');
  if (!batchLoaded) {
    list.setAttribute('aria-busy', 'true');
    get('update').textContent = '正在读取选题…';
    const retry = list.querySelector('button');
    if (retry) { retry.disabled = true; retry.textContent = '正在重试…'; }
  } else get('workspace').setAttribute('aria-busy', 'true');
  try {
    const [response, moderation] = await Promise.all([
      fetch('data/latest.json', {cache: 'no-cache', signal}),
      fetch('data/publication.json', {cache: 'no-cache', signal})
        .then(response => response.ok ? response.json() : null).catch(() => null),
    ]);
    if (!response.ok) throw new Error('选题数据不可用');
    let batch = await response.json();
    if (![1, 2, 3, 4, 5, 6, 7].includes(batch.version) || !Array.isArray(batch.items)) throw new Error('选题数据格式不正确');
    if (moderation && Array.isArray(moderation.removed)) removedEvents = new Set(moderation.removed);
    latestEdition = batch.updated_at;
    let record;
    if (targetId) {
      record = await batchHistory.find(targetId);
      if (!record) throw new Error('该批次已不在最近 5 天的选题历史中。');
      const historyResponse = await fetch(record.manifest_url, {cache:'no-cache', credentials:'omit', signal});
      if (!historyResponse.ok) throw new Error('暂时无法读取这批历史选题。');
      batch = historicalBatch(await historyResponse.json(), record, [...removedEvents]);
    } else batch = {...batch, items:batch.items.filter(entry => !removedEvents.has(entry.id))};
    if (revision !== loadRevision) return false;
    get('workspace').dataset.latestEdition = latestEdition;
    if (automatic && batchLoaded && !targetId && batchEdition !== batch.updated_at) {
      // Background checks can remove moderated entries, but never replace the work being read.
      entries = entries.filter(entry => !removedEvents.has(entry.id));
      document.dispatchEvent(new CustomEvent('picks:available', {detail:{edition:latestEdition}}));
      render({passive:true});
      return true;
    }
    const updated = new Date(batch.updated_at);
    const isToday = batch.date === dayKey(new Date());
    get('title').textContent = targetId ? '历史精选' : isToday ? '今日精选' : '最近一期精选';
    get('edition-date').dateTime = batch.date;
    get('edition-date').textContent = batch.date.replaceAll('-', ' / ');
    get('update').textContent = (isToday ? '' : dateFormatter.format(updated) + ' ') + clockFormatter.format(updated) + ' 更新'
      + (targetId ? ' · ' + batch.items.length + ' 条' : '');
    const editionChanged = batchEdition !== batch.updated_at;
    const old = new Map(entries.map(entry => [entry.id, entry]));
    entries = batch.items.map(next => {
      const prior = old.get(next.id);
      return !editionChanged && prior && JSON.stringify(prior) === JSON.stringify(next) ? prior : next;
    });
    const byId = new Map(entries.map(entry => [entry.id, entry]));
    for (const [id, node] of cards) {
      if (old.get(id) !== byId.get(id)) {
        cardVisibility.unobserve(node);
        onScreenCards.delete(node);
        node.remove();
        cards.delete(id);
      }
    }
    if (shownId && old.get(shownId) !== byId.get(shownId)) shownId = undefined;
    searchIndex.clear();
    for (const entry of entries) searchIndex.set(entry.id, searchableText(entry));
    if (!batchLoaded || batchId !== targetId) {
      retainedEntry = undefined;
      readRoute();
    }
    batchLoaded = true;
    batchDate = batch.date;
    batchEdition = batch.updated_at;
    batchId = targetId;
    for (const entry of entries) {
      if (flagFor(entry.id).status === 'posted' && !publicationFor(entry.id)?.manual && !publicationFor(entry.id)?.has_success) {
        rememberManualPublication(entry, batchEdition, null);
      }
    }
    const workspace = get('workspace');
    workspace.dataset.edition = batchEdition;
    workspace.dataset.batch = batchId;
    get('return-latest').hidden = !batchId;
    get('return-latest').href = historyURL('', batchHref());
    batchHistory.setCurrent(batchId,batchEdition);
    document.dispatchEvent(new Event('picks:edition'));
    workspace.querySelector('.filters').hidden = !entries.length;
    list.toggleAttribute('data-long', entries.length > 40);
    if (watchedRemoval && !byId.has(watchedRemoval.id)) {
      inform('该选题已从公开站移除。');
      watchedRemoval = undefined;
    } else if (refresh && !automatic) inform('已检查这批选题。');
    render();
    return true;
  } catch (error) {
    if (revision !== loadRevision || loadController.signal.aborted) return false;
    if (batchLoaded) {
      writeRoute();
      if (!automatic) inform(targetId ? error.message || '历史读取失败，当前选题仍可使用。' : '刷新失败，当前选题仍可使用。');
    } else {
      get('update').textContent = targetId ? '暂时无法读取这批历史选题。' : '暂时无法读取选题。';
      list.replaceChildren(empty(targetId ? error.message : '检查网络后可以重试。',
        targetId ? '返回最新一批' : '重新加载', targetId ? () => selectBatch('') : () => load()));
    }
    return false;
  } finally {
    if (revision === loadRevision) {
      loading = false;
      list.setAttribute('aria-busy', 'false');
      get('workspace').removeAttribute('aria-busy');
      if (watchedRemoval) scheduleRemovalCheck(12000);
    }
  }
}

async function selectBatch(id) {
  const url = historyURL(id, batchHref());
  if (id === batchId && batchLoaded) { changeCollection('pending'); return true; }
  navigationRevision++;
  history.pushState(null, '', url);
  const selected = await load(false,false,id);
  if (selected) {
    get('list').scrollTop = 0;
    get('preview').scrollTop = 0;
  }
  return selected;
}

// The import identifies one local post. Do not carry it to an unrelated daily batch.
function batchHref() {
  const url = new URL(location.href);
  url.searchParams.delete('import');
  return url.href;
}

const xImports = mountXImport({
  inform,
  changed() {
    if (collection === 'imports') render({passive:true});
  },
  dismiss() {
    if (linkedImport) { linkedImport = ''; render(); }
  },
  select(job) {
    navigationRevision++;
    linkedImport = '';
    collection = 'imports';
    retainedEntry = undefined;
    scope = 'all';
    get('query').value = '';
    get('media-filter').value = get('state-filter').value = 'all';
    selectedId = job.entry.id;
    detailRequested = true;
    render();
    keepSelectedVisible();
    const opener = get('preview').querySelector('.publish-open');
    if (shownEntry === job.entry && opener?.getAttribute('aria-expanded') === 'false') opener.click();
    get('preview').querySelector('.detail-title')?.focus({preventScroll:true});
    if (mobile.matches) get('preview').scrollTop = 0;
  }
});

const batchHistory = mountBatchHistory({
  href: batchHref,
  button:get('batch-history-open'), panel:get('batch-history-panel'),
  list:get('batch-history-list'), status:get('batch-history-status'),
  latest:get('batch-history-latest'), close:get('batch-history-close'), select:selectBatch, inform,
});
get('return-latest').addEventListener('click', event => {
  if (event.button || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
  event.preventDefault();
  selectBatch('');
});

get('list').addEventListener('keydown', event => {
  const opener = event.target.closest('.card-open');
  if (!opener || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
  const index = visible.findIndex(entry => entry.id === opener.closest('.card').dataset.entry);
  const positions = {ArrowUp: index - 1, ArrowDown: index + 1, Home: 0, End: visible.length - 1};
  if (!Object.hasOwn(positions, event.key)) return;
  event.preventDefault();
  const next = visible[positions[event.key]];
  if (!next || next.id === visible[index]?.id) return;
  const target = cards.get(next.id).querySelector('.card-open');
  if (mobile.matches) {
    target.focus({preventScroll: true});
    keepSelectedVisible(cards.get(next.id));
  } else {
    openEntry(next.id, {revealSelection: true});
    target.focus({preventScroll: true});
  }
});
get('preview').addEventListener('keydown', event => {
  if (event.defaultPrevented || event.key !== 'Escape' || !mobile.matches || !detailRequested) return;
  if (document.fullscreenElement || event.target.closest('video, input, select, textarea, [contenteditable=true]')) return;
  event.preventDefault();
  closeDetail();
});

get('scopes').addEventListener('click', (event) => {
  const tab = event.target.closest('button[data-scope]');
  if (tab) changeScope(tab.dataset.scope);
});
function queueSearch(event) {
  navigationRevision++;
  retainedEntry = undefined;
  if (event.isComposing || searchFrame) return;
  searchFrame = requestAnimationFrame(() => { searchFrame = 0; render(); });
}
get('query').addEventListener('input', queueSearch);
get('query').addEventListener('compositionend', queueSearch);
for (const id of ['media-filter', 'state-filter']) {
  get(id).addEventListener('change', () => { navigationRevision++; retainedEntry = undefined; render(); });
}
get('clear-filters').addEventListener('click', clearFilters);
get('collections').addEventListener('click', event => {
  const button = event.target.closest('button[data-collection]');
  if (button) changeCollection(button.dataset.collection);
});
get('history-retry').addEventListener('click', () => refreshPublications());
subscribePublications(() => {
  if (refreshingHistory) return;
  refreshingHistory = true;
  try { render({passive: true}); } finally { refreshingHistory = false; }
});
function setScrollPolicy() {
  if ('scrollRestoration' in history) history.scrollRestoration = 'manual';
}
setScrollPolicy();
mobile.addEventListener('change', () => {
  setScrollPolicy();
  if (mobile.matches && shownId && !detailRequested && get('preview').contains(document.activeElement)) {
    detailRequested = true;
    writeRoute();
  }
  showPreview();
  keepSelectedVisible();
});
window.addEventListener('popstate', () => {
  if (!automaticBack) navigationRevision++;
  automaticBack = false;
  const leaving = detailRequested;
  const requestedBatch = new URLSearchParams(location.search).get('batch') || '';
  readRoute();
  if (requestedBatch !== batchId) { load(false,false,requestedBatch); return; }
  render();
  if (mobile.matches && leaving && !detailRequested) {
    focusList(history.state?.picksFocus || selectedId, history.state?.picksScroll || 0, history.state?.picksTop);
  } else if (mobile.matches && detailRequested) {
    get('preview').querySelector('.detail-title')?.focus({preventScroll: true});
    get('preview').scrollTop = 0;
  }
});
window.addEventListener('storage', event => {
  if (event.key !== storageKey && event.key !== null) return;
  try { syncFlags(); } catch { return; }
  render();
});
function mountFloatingWorkbench() {
  const bar = get('workbench-float'), grip = bar?.querySelector('.workbench-grip');
  if (!bar || !grip) return;
  const key = 'x-picks-workbench-position-v1';
  let saved = null, drag = null;
  try {
    const value = JSON.parse(localStorage.getItem(key));
    if (value && Number.isFinite(value.x) && Number.isFinite(value.y)) {
      saved = {x: Math.max(0, Math.min(1, value.x)), y: Math.max(0, Math.min(1, value.y))};
    }
  } catch {}
  const inset = 5;
  function range() {
    return {x: Math.max(0, document.documentElement.clientWidth - bar.offsetWidth - 2 * inset),
      y: Math.max(0, window.innerHeight - bar.offsetHeight - 2 * inset)};
  }
  function position(x, y) {
    const r = range();
    x = Math.min(inset + r.x, Math.max(inset, x));
    y = Math.min(inset + r.y, Math.max(inset, y));
    bar.style.left = x + 'px'; bar.style.top = y + 'px'; bar.style.right = 'auto';
  }
  function remember() {
    const r = range(), rect = bar.getBoundingClientRect();
    saved = {x: r.x ? Math.max(0, Math.min(1, (rect.left - inset) / r.x)) : 0,
      y: r.y ? Math.max(0, Math.min(1, (rect.top - inset) / r.y)) : 0};
    try { localStorage.setItem(key, JSON.stringify(saved)); } catch {}
  }
  function layout() {
    if (drag) return;
    const r = range();
    if (saved) { position(inset + saved.x * r.x, inset + saved.y * r.y); return; }
    const desktop = window.innerWidth > 800, main = get('workspace')?.getBoundingClientRect();
    const x = desktop && main ? Math.min(inset + r.x, main.right + 7) : inset + r.x;
    position(x, Math.max(65, window.innerHeight * (desktop ? .31 : .58)));
  }
  function reset() {
    saved = null;
    try { localStorage.removeItem(key); } catch {}
    layout();
  }
  grip.addEventListener('pointerdown', event => {
    if (event.button !== 0 || drag) return;
    const rect = bar.getBoundingClientRect();
    drag = {id: event.pointerId, dx: event.clientX - rect.left, dy: event.clientY - rect.top, moved: false, x:event.clientX, y:event.clientY};
    grip.setPointerCapture(event.pointerId);
    bar.setAttribute('data-dragging','');
  });
  grip.addEventListener('pointermove', event => {
    if (!drag || event.pointerId !== drag.id) return;
    if (Math.hypot(event.clientX-drag.x, event.clientY-drag.y) > 3) drag.moved = true;
    if (drag.moved) position(event.clientX-drag.dx,event.clientY-drag.dy);
  });
  const finish = event => {
    if (!drag || event.pointerId !== drag.id) return;
    const moved = drag.moved;
    drag = null; bar.removeAttribute('data-dragging');
    if (moved) remember();
  };
  for (const name of ['pointerup','pointercancel','lostpointercapture']) grip.addEventListener(name, finish);
  grip.addEventListener('dblclick', reset);
  grip.addEventListener('keydown', event => {
    const offsets = {ArrowLeft:[-1,0],ArrowRight:[1,0],ArrowUp:[0,-1],ArrowDown:[0,1]};
    if (event.key === 'Home') { event.preventDefault(); reset(); return; }
    if (!offsets[event.key]) return;
    event.preventDefault();
    const [x,y]=offsets[event.key], rect=bar.getBoundingClientRect(), step=event.shiftKey?40:10;
    position(rect.left+x*step,rect.top+y*step);remember();
  });
  window.addEventListener('resize', layout);
  layout();
}
mountFloatingWorkbench();
mountAnalytics({button: get("analytics-open"), inform});
mountComments({button: get("comments-open"), inform});
refreshPublications();
load();
