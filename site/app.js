import {feedbackURL, removeURL} from "./feedback.js?v=5";
import {mountPublisher} from "./publisher.js?v=1";

const scopeLabels = {game: '游戏与开发', ai: 'AI', github: 'GitHub'};
const mediaLabels = {image: '图片', video: '视频', gif: 'GIF', text: '纯文本'};
const stateLabels = {skipped: '已跳过', posted: '已发'};
const timezone = 'Asia/Shanghai';
const dateFormatter = new Intl.DateTimeFormat('zh-CN', {timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit'});
const clockFormatter = new Intl.DateTimeFormat('zh-CN', {timeZone: timezone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23'});
const mobile = matchMedia('(max-width: 800px)');
const storageKey = 'x-picks-user-state-v1';
const get = (id) => document.getElementById(id);

let entries = [];
let scope = 'all';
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
let shareRequest;
let previewAutoplay;
let detailRequested = false;
let navigationRevision = 0;
let automaticBack = false;
const searchIndex = new Map();
const cards = new Map();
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
const statusTitles = {all: '全部状态', todo: '待看', saved: '收藏', skipped: '已跳过', posted: '已发'};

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
  return entry.sources?.length ? entry.sources : (entry.url ? [{label: entry.original ? '主参考资料' : '官方来源', url: entry.url}] : []);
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
  const opener = node.querySelector('.card-open');
  opener.setAttribute('aria-controls', 'preview');
  opener.setAttribute('aria-description', formatLabel(entry.media));
  node.querySelector('.card-title').textContent = entry.title;
  opener.addEventListener('click', () => openEntry(entry.id));
  return node;
}

function updateCard(node, id) {
  const labels = flagFor(id);
  const text = [labels.saved ? '已收藏' : '', stateLabels[labels.status] || ''].filter(Boolean).join(' · ');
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
    const msg = entries.length ? '没有符合当前筛选的选题。' : '这期暂时没有选题。';
    if (list.firstElementChild?.dataset.message !== msg) {
      const panel = empty(msg, entries.length ? '清除筛选' : '', clearFilters);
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
  const values = {scope, media: get('media-filter').value, state: get('state-filter').value,
    q: get('query').value, pick: detailRequested ? selectedId : ''};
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
  scope = Object.hasOwn(scopeLabels, params.get('scope')) ? params.get('scope') : 'all';
  for (const [id, key] of [['media-filter', 'media'], ['state-filter', 'state']]) {
    const select = get(id);
    select.value = params.get(key) || 'all';
    if (select.selectedIndex < 0) select.value = 'all';
  }
  get('query').value = params.get('q') || '';
  selectedId = params.get('pick') || history.state?.picksFocus;
  detailRequested = Boolean(params.get('pick'));
}

function focusList(id, scroll, top) {
  requestAnimationFrame(() => {
    if (!mobile.matches || detailRequested) return;
    const candidate = cards.get(id);
    const card = candidate?.isConnected ? candidate : cards.get(selectedId);
    (card?.querySelector('.card-open') || get('query')).focus({preventScroll: true});
    if (card && Number.isFinite(top)) {
      window.scrollBy(0, card.getBoundingClientRect().top - top);
    } else {
      window.scrollTo(0, scroll);
      card?.scrollIntoView({block: 'nearest'});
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

function keepSelectedVisible() {
  if (mobile.matches) return;
  const list = get('list');
  const row = cards.get(selectedId);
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
  renderPreview(visible.find(entry => entry.id === selectedId), direction);
}

function openEntry(id) {
  navigationRevision++;
  const oldId = selectedId;
  const fromList = mobile.matches && !detailRequested;
  const direction = fromList ? 1 : Math.sign(visible.findIndex(item => item.id === id) -
    visible.findIndex(item => item.id === oldId));
  if (fromList) {
    listScroll = window.scrollY;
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
    window.scrollTo(0, 0);
  } else if (heading) {
    const bounds = heading.getBoundingClientRect();
    if (bounds.top < 0 || bounds.bottom > window.innerHeight) {
      get('preview').scrollIntoView({block: 'start'});
    }
    keepSelectedVisible();
  }
}

function moveSelection(step) {
  const index = visible.findIndex(entry => entry.id === selectedId);
  const next = visible[index + step];
  if (!next) return;
  openEntry(next.id);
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
  sourceMarkerTitle = 'X 每日选题 · ' + nonce;
  document.title = sourceMarkerTitle;
  window.__xPicksSource = {nonce, key, expires: now + 60000, title: picksPageTitle};
  markerTimer = setTimeout(clearSourceMarker, 60000);
  return nonce;
}
window.addEventListener('pagehide', clearSourceMarker);

function configureCompose(detail, entry, attachment) {
  const compose = detail.querySelector('.compose');
  const composeLabel = compose.querySelector('.compose-label');
  const web = detail.querySelector('.compose-web');
  const hint = detail.querySelector('.handoff');
  const webUrl = 'https://x.com/intent/tweet?' + new URLSearchParams({text: entry.body});
  compose.href = webUrl;
  if (!attachment) {
    hint.hidden = true;
    return;
  }
  web.href = webUrl;
  if (/^Win/i.test(navigator.userAgentData?.platform || navigator.platform)) {
    const nativeUrl = 'xpicks-draft://compose/' + encodeURIComponent(batchDate) + '/' + encodeURIComponent(entry.id)
      + '?edition=' + encodeURIComponent(batchEdition);
    compose.title = '在当前 Ego Space 的 X 标签中附上' + (attachment.video ? '原片' : '附件');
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
      compose.href = nativeUrl + '&source=' + markDraftSource(nativeUrl);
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
  const accepts = (file) => navigator.canShare?.({files: [file], text: entry.body});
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
      await navigator.share({files: [file], text: entry.body});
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
    area.replaceChildren();
    area.hidden = true;
    shownId = undefined;
    return;
  }
  area.hidden = false;
  if (shownId === entry.id) {
    updateActions(area, entry);
    return;
  }
  shareRequest?.abort();
  releaseVideo();
  shownId = entry.id;
  const detail = get('detail-template').content.firstElementChild.cloneNode(true);
  const query = (selector) => detail.querySelector(selector);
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
    vote.href = feedbackURL(entry, batchDate, Number(vote.dataset.value));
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
  removal.href = removeURL(entry, batchDate);
  removal.addEventListener('click', () => {
    watchedRemoval = {id: entry.id, until: Date.now() + 180000};
    refresh.hidden = false;
    scheduleRemovalCheck(8000);
    inform('在 GitHub 确认后，本页会检查移除结果。');
  });
  refresh.addEventListener('click', () => load(true));
  if (entry.url) {
    const official = query('.official');
    official.before(entry.body.slice(bodyText.length, -entry.url.length));
    official.href = entry.url;
    official.textContent = entry.url;
  } else {
    query('.official').hidden = true;
  }
  showReason(detail, entry, references);
  const postFile = postAttachment(entry);
  configureCompose(detail, entry, postFile);
  mountPublisher(detail, entry, {date: batchDate, edition: batchEdition, markSource: markDraftSource, inform, copyBody});
  if (entry.media) {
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
    const copied = await copyBody(entry.body);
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
      const status = flagFor(entry.id).status === value ? '' : value;
      changeFlag(entry.id, 'status', status, status ? text : '已恢复为待看', selector);
    });
  }
  updateActions(detail, entry);
  area.replaceChildren(detail);
  reveal(detail, direction ? direction * 8 : 3, 'view', direction ? 'X' : 'Y');
}

function changeFlag(id, key, value, message, selector) {
  const old = flagFor(id)[key] ?? (key === 'saved' ? false : '');
  const restoreScroll = window.scrollY;
  const revision = navigationRevision;
  const wasDetail = detailRequested;
  const stored = saveFlag(id, {[key]: value});
  const entry = visible.find(item => item.id === id);
  if (entry && matchesState(entry, get('state-filter').value)) {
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
      if (displaced && wasDetail) window.scrollTo(0, restoreScroll);
    }
    inform(persisted ? '已撤销' : '已在本页撤销');
  });
}

function updateActions(root, entry) {
  const index = visible.findIndex(item => item.id === entry.id);
  const position = root.querySelector('.position');
  const value = (index + 1) + ' / ' + visible.length;
  if (position.textContent !== value) position.textContent = value;
  root.querySelector('.neighbors').hidden = visible.length < 2;
  root.querySelector('.previous').disabled = index <= 0;
  root.querySelector('.next').disabled = index >= visible.length - 1;
  const {saved, status} = flagFor(entry.id);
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
  skip.textContent = status === 'skipped' ? '已跳过' : '跳过';
  skip.title = status === 'skipped' ? '撤销跳过' : '跳过这条选题';
  skip.setAttribute('aria-pressed', String(status === 'skipped'));
  const mark = root.querySelector('.post-state');
  mark.textContent = status === 'posted' ? '已发' : '标记已发';
  mark.title = status === 'posted' ? '撤销已发标记' : '标记选题为已发';
  mark.setAttribute('aria-pressed', String(status === 'posted'));
}

function searchableText(entry) {
  const references = sourcesFor(entry).flatMap(source => [source.label, source.url]);
  return [entry.title, entry.topic, entry.body, categoryLabel(entry), formatLabel(entry.media),
    entry.url, entry.repository?.url, entry.media?.source, ...references].filter(Boolean).join('\n').normalize('NFKC').toLowerCase();
}

function updateStateCounts() {
  const counts = {todo: 0, saved: 0, skipped: 0, posted: 0};
  for (const entry of stateCandidates) {
    const flag = flagFor(entry.id);
    if (flag.saved) counts.saved++;
    counts[stateLabels[flag.status] ? flag.status : 'todo']++;
  }
  for (const option of get('state-filter').options) {
    const label = option.value === 'all' ? statusTitles.all : statusTitles[option.value] + ' · ' + counts[option.value];
    if (option.textContent !== label) option.textContent = label;
  }
}

function render() {
  if (!batchLoaded) return;
  const terms = get('query').value.normalize('NFKC').trim().toLowerCase().split(/\s+/).filter(Boolean);
  const media = get('media-filter').value;
  const state = get('state-filter').value;
  const previous = visible;
  const previousId = selectedId;
  const mobileDetail = mobile.matches && detailRequested && get('workbench').classList.contains('show-detail');
  const focusInDetail = get('preview').contains(document.activeElement);
  const candidates = entries.filter(entry =>
    (scope === 'all' || entry.scope === scope || entry.repository?.domain === scope || (scope === 'github' && entry.repository))
      && (media === 'all' || (entry.media?.type || 'text') === media || (media === 'video' && entry.media?.preview_video))
      && terms.every(term => searchIndex.get(entry.id).includes(term)));
  visible = candidates.filter(entry => matchesState(entry, state));
  if (mobileDetail && !visible.length && history.state?.picksFromList) {
    if (!automaticBack) { automaticBack = true; history.back(); }
    return;
  }
  stateCandidates = candidates;
  updateStateCounts();
  for (const button of get('scopes').querySelectorAll('button')) {
    button.setAttribute('aria-pressed', String(button.dataset.scope === scope));
  }
  if (!visible.some(entry => entry.id === selectedId)) {
    const oldIndex = previous.findIndex(entry => entry.id === selectedId);
    const activeIds = new Set(visible.map(entry => entry.id));
    const nearby = oldIndex < 0 ? [] : [...previous.slice(oldIndex + 1), ...previous.slice(0, oldIndex).reverse()];
    selectedId = (nearby.find(entry => activeIds.has(entry.id)) || visible[0])?.id;
    if (!selectedId || oldIndex < 0) detailRequested = false;
  }
  const filtered = Boolean(terms.length || scope !== 'all' || media !== 'all' || state !== 'all');
  get('clear-filters').hidden = !filtered || !visible.length;
  const count = (filtered ? visible.length + ' / ' + entries.length : entries.length) + ' 条';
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
  if (previousId !== selectedId || rowsChanged) keepSelectedVisible();
  if (previousId !== selectedId && (mobileDetail || focusInDetail)) {
    const target = selectedId ? get('preview').querySelector('h2') : get('list').querySelector('button');
    target?.focus({preventScroll: true});
    if (mobileDetail) window.scrollTo(0, 0);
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

async function load(refresh = false, automatic = false) {
  if (loading) return;
  loading = true;
  const list = get('list');
  if (!batchLoaded) {
    list.setAttribute('aria-busy', 'true');
    get('update').textContent = '正在读取选题…';
    const retry = list.querySelector('button');
    if (retry) { retry.disabled = true; retry.textContent = '正在重试…'; }
  }
  try {
    const response = await fetch('data/latest.json', {cache: 'no-cache'});
    if (!response.ok) throw new Error('选题数据不可用');
    const batch = await response.json();
    if (![1, 2, 3, 4, 5, 6].includes(batch.version) || !Array.isArray(batch.items)) throw new Error('选题数据格式不正确');
    const updated = new Date(batch.updated_at);
    const isToday = batch.date === dayKey(new Date());
    get('title').textContent = isToday ? '今日精选' : '最近一期精选';
    get('edition-date').dateTime = batch.date;
    get('edition-date').textContent = batch.date.replaceAll('-', ' / ');
    get('update').textContent = '北京时间 ' + clockFormatter.format(updated) + ' 更新'
      + (isToday ? '' : ' · 今日尚无新一期');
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
    if (!batchLoaded) readRoute();
    batchLoaded = true;
    batchDate = batch.date;
    batchEdition = batch.updated_at;
    get('workspace').dataset.edition = batchEdition;
    document.dispatchEvent(new Event('picks:edition'));
    get('workspace').querySelector('.filters').hidden = !entries.length;
    list.toggleAttribute('data-long', entries.length > 40);
    if (watchedRemoval && !byId.has(watchedRemoval.id)) {
      inform('该选题已从公开站移除。');
      watchedRemoval = undefined;
    } else if (refresh && !automatic) {
      inform('已检查最新选题。');
    }
    render();
  } catch {
    if (batchLoaded) {
      if (!automatic) inform('刷新失败，当前选题仍可使用。');
    } else {
      get('update').textContent = '暂时无法读取选题。';
      list.replaceChildren(empty('检查网络后可以重试。', '重新加载', () => load()));
    }
  } finally {
    loading = false;
    list.setAttribute('aria-busy', 'false');
    if (watchedRemoval) scheduleRemovalCheck(12000);
  }
}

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
  if (mobile.matches) target.focus();
  else {
    openEntry(next.id);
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
  if (event.isComposing || searchFrame) return;
  searchFrame = requestAnimationFrame(() => { searchFrame = 0; render(); });
}
get('query').addEventListener('input', queueSearch);
get('query').addEventListener('compositionend', queueSearch);
for (const id of ['media-filter', 'state-filter']) {
  get(id).addEventListener('change', () => { navigationRevision++; render(); });
}
get('clear-filters').addEventListener('click', clearFilters);
function setScrollPolicy() {
  if ('scrollRestoration' in history) history.scrollRestoration = mobile.matches ? 'manual' : 'auto';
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
  readRoute();
  render();
  if (mobile.matches && leaving && !detailRequested) {
    focusList(history.state?.picksFocus || selectedId, history.state?.picksScroll || 0, history.state?.picksTop);
  } else if (mobile.matches && detailRequested) {
    get('preview').querySelector('.detail-title')?.focus({preventScroll: true});
    window.scrollTo(0, 0);
  }
});
window.addEventListener('storage', event => {
  if (event.key !== storageKey && event.key !== null) return;
  try { syncFlags(); } catch { return; }
  render();
});
load();
