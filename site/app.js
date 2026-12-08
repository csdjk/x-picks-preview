import {feedbackURL, removeURL} from "./feedback.js?v=5";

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
let batchEdition;
let shareRequest;
let detailRequested = false;
const searchIndex = new Map();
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

function inform(message) {
  clearTimeout(feedbackTimer);
  get('toast').hidden = false;
  get('toast').textContent = message;
  feedbackTimer = setTimeout(() => { get('toast').hidden = true; }, 4800);
}

function flagFor(id) {
  const value = Object.hasOwn(flags, id) && flags[id];
  return value && typeof value === 'object' ? value : {};
}

function saveFlag(id, patch) {
  try { flags = {...flags, ...readFlags()}; } catch {}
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
  get('query').focus({preventScroll: true});
}

function changeScope(nextScope) {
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

function projectPageLink(link, entry, includeRepository = false) {
  if (!entry.repository || !entry.url || entry.original) return;
  const host = new URL(entry.url).hostname.replace(/^www\./, '');
  if (['x.com', 'twitter.com'].includes(host)) return;
  const isRepository = host === 'github.com';
  if (isRepository && !includeRepository) return;
  const labels = {'github.com': 'GitHub 仓库', 'huggingface.co': '项目页', 'arxiv.org': '论文页'};
  const label = labels[host] || '项目官网';
  link.href = entry.url;
  link.textContent = label + ' ↗';
  link.title = entry.url;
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

function card(entry) {
  const node = get('card-template').content.firstElementChild.cloneNode(true);
  const marker = node.querySelector('.card-icon');
  const labels = flagFor(entry.id);
  const asset = entry.media;
  const type = asset?.type || 'text';
  const showcase = entry.showcase && entry.showcase.kind !== 'analysis';
  if (showcase && asset) node.classList.add('showcase-card');
  marker.textContent = mediaLabels[type];
  const thumbnail = type === 'image' || type === 'gif' ? asset.path : asset?.poster;
  if (thumbnail) {
    const thumb = document.createElement('img');
    thumb.alt = '';
    thumb.loading = 'lazy';
    thumb.decoding = 'async';
    if (showcase) thumb.addEventListener('load', () => {
      marker.classList.toggle('portrait', thumb.naturalHeight > thumb.naturalWidth);
    }, {once: true});
    thumb.addEventListener('error', () => {
      node.classList.remove('showcase-card');
      marker.classList.remove('video-thumb');
      marker.textContent = mediaLabels[type];
    }, {once: true});
    if (type === 'video' || asset.preview_video) marker.classList.add('video-thumb');
    thumb.src = thumbnail;
    marker.replaceChildren(thumb);
  }
  node.dataset.entry = entry.id;
  const opener = node.querySelector('.card-open');
  const primary = sourcesFor(entry)[0];
  const source = node.querySelector('.card-source');
  if (primary) {
    source.href = primary.url;
    const sourceText = showcaseSource(entry);
    if (sourceText) source.href = entry.showcase.post;
    source.textContent = (sourceText || primary.label) + ' ↗';
    source.title = sourceText && Number.isSafeInteger(entry.showcase.views)
      ? entry.showcase.views.toLocaleString('zh-CN') + ' 次帖子浏览 · ' + dayKey(new Date(entry.showcase.observed_at)) + ' 采集'
      : new URL(source.href).hostname;
    projectPageLink(sourceText ? node.querySelector('.card-project') : source, entry, true);
  } else {
    source.hidden = true;
  }
  for (const vote of node.querySelectorAll('.vote')) {
    vote.href = feedbackURL(entry, batchDate, Number(vote.dataset.value));
    vote.title = vote.getAttribute('aria-label') + '，在 GitHub 确认';
  }
  opener.setAttribute('aria-current', String(entry.id === selectedId));
  node.querySelector('.topic').textContent = categoryLabel(entry) + ' · ' + formatLabel(asset);
  node.querySelector('.card-state').textContent = [labels.saved ? '已收藏' : '', stateLabels[labels.status] || ''].filter(Boolean).join(' · ');
  node.querySelector('.card-title').textContent = entry.title;
  node.querySelector('.card-desc').textContent = (showcase && entry.showcase.hook) || shortBody(entry).split('\n')[0];
  opener.addEventListener('click', () => openEntry(entry.id));
  return node;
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

function focusList(id, scroll) {
  requestAnimationFrame(() => {
    if (!mobile.matches || detailRequested) return;
    const card = [...get('list').children].find(node => node.dataset.entry === id);
    (card?.querySelector('.card-open') || get('query')).focus({preventScroll: true});
    window.scrollTo(0, scroll);
  });
}

function closeDetail() {
  if (history.state?.picksFromList) {
    history.back();
    return;
  }
  detailRequested = false;
  render();
  focusList(selectedId, listScroll);
}

function showPreview() {
  get('workbench').classList.toggle('show-detail', mobile.matches && detailRequested);
  // A hidden mobile detail must not request a video or a full-size image.
  if (mobile.matches && !detailRequested) {
    shareRequest?.abort();
    if (shownId) get('preview').replaceChildren();
    shownId = undefined;
    return;
  }
  renderPreview(visible.find(entry => entry.id === selectedId));
}

function openEntry(id) {
  const fromList = mobile.matches && !detailRequested;
  if (fromList) {
    listScroll = window.scrollY;
    history.replaceState({...history.state, picksFocus: id, picksScroll: listScroll}, '');
  }
  selectedId = id;
  detailRequested = true;
  writeRoute(fromList);
  for (const node of get('list').querySelectorAll('[data-entry]')) {
    node.querySelector('.card-open').setAttribute('aria-current', String(node.dataset.entry === id));
  }
  showPreview();
  const heading = get('preview').querySelector('h2');
  if (mobile.matches) {
    heading?.focus({preventScroll: true});
    window.scrollTo(0, 0);
  } else if (heading) {
    const bounds = heading.getBoundingClientRect();
    if (bounds.top < 0 || bounds.bottom > window.innerHeight) {
      get('preview').scrollIntoView({block: 'start'});
    }
    const list = get('list');
    const current = list.querySelector('[aria-current=true]')?.closest('.card');
    if (current) {
      const panel = list.getBoundingClientRect();
      const card = current.getBoundingClientRect();
      if (card.top < panel.top) list.scrollTop += card.top - panel.top;
      else if (card.bottom > panel.bottom) list.scrollTop += card.bottom - panel.bottom;
    }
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
  if (!reason || typeof reason.difference !== 'string' || typeof reason.takeaway !== 'string') return;
  const panel = detail.querySelector('.selection-reason');
  panel.hidden = false;
  panel.querySelector('.reason-kind').textContent = entry.original ? '原创选题' : '外部作品';
  panel.querySelector('.reason-difference').textContent = reason.difference;
  panel.querySelector('.reason-takeaway').textContent = reason.takeaway;
  const observed = entry.showcase;
  if (Number.isSafeInteger(observed?.views) && observed.observed_at) {
    const metric = panel.querySelector('.reason-metrics');
    const at = new Date(observed.observed_at);
    metric.textContent = 'X 原帖 ' + observed.views.toLocaleString('zh-CN') + ' 次浏览，'
      + dateFormatter.format(at) + ' ' + clockFormatter.format(at) + '（北京时间）采集。';
    metric.hidden = false;
  }
  if (entry.original) return;
  const links = panel.querySelector('.reason-links');
  const discovery = sources.find(source => source.kind === 'discovery' && source.label.includes('发现'))
    || sources.find(source => source.kind === 'discovery');
  const official = sources.find(source => source.kind === 'official' && source.url === entry.url);
  for (const [reference, label] of [[discovery, discovery?.label === 'X 代表帖' ? 'X 代表帖' : '发现线索'], [official, '作品核验']]) {
    if (!reference) continue;
    const anchor = document.createElement('a');
    anchor.href = reference.url;
    anchor.rel = 'noopener noreferrer';
    anchor.target = '_blank';
    const url = new URL(reference.url);
    const account = /^(?:www\.)?(?:x|twitter)\.com$/.test(url.hostname) && url.pathname.match(/^\/(\w+)\/status\//);
    anchor.textContent = label + ' · ' + (account ? '@' + account[1] + ' 原帖' : url.hostname) + ' ↗';
    links.append(anchor);
    links.hidden = false;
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

function configureCompose(detail, entry, attachment) {
  const compose = detail.querySelector('.compose');
  const web = detail.querySelector('.compose-web');
  const hint = detail.querySelector('.handoff');
  const webUrl = 'https://x.com/intent/tweet?' + new URLSearchParams({text: entry.body});
  compose.href = webUrl;
  if (!attachment) {
    hint.textContent = '打开 X 后可编辑文案，再由你发布。';
    return;
  }
  web.href = webUrl;
  const downloadLabel = attachment.video ? '下载原片' : '下载附件';
  const webHint = '网页编辑器会预填文案。点「' + downloadLabel + '」可取得需要手动添加的文件。';
  if (/^Win/i.test(navigator.userAgentData?.platform || navigator.platform)) {
    compose.href = 'xpicks-draft://compose/' + encodeURIComponent(batchDate) + '/' + encodeURIComponent(entry.id)
      + '?edition=' + encodeURIComponent(batchEdition);
    compose.removeAttribute('target');
    web.hidden = false;
    hint.textContent = '本机助手会打开 X 并添加' + (attachment.video ? '原片' : '附件') + '。如果没有打开，可使用「X 网页版」。';
    return;
  }

  const share = detail.querySelector('.share-file');
  const accepts = (file) => navigator.canShare?.({files: [file], text: entry.body});
  if (!attachment.mime || !navigator.share || typeof File === 'undefined' ||
      !accepts(new File([], attachment.filename, {type: attachment.mime}))) {
    compose.textContent = '去 X 网页版 ↗';
    hint.textContent = webHint;
    return;
  }
  compose.hidden = true;
  web.hidden = false;
  share.hidden = false;
  const initialHint = '在系统分享面板选择 X，可将文案与附件交给 X。';
  hint.textContent = initialHint;
  let file;
  share.addEventListener('click', async () => {
    if (share.disabled) return;
    share.disabled = true;
    try {
      if (!file) {
        hint.textContent = attachment.video ? '正在准备视频…' : '正在准备附件…';
        shareRequest = new AbortController();
        const response = await fetch(attachment.path, {signal: shareRequest.signal});
        if (!response.ok) throw new Error('fetch');
        const blob = await response.blob();
        if (!share.isConnected) return;
        if (!blob.size) throw new Error('empty');
        file = new File([blob], attachment.filename, {type: attachment.mime});
        if (!accepts(file)) {
          file = undefined;
          share.hidden = true;
          web.hidden = true;
          compose.textContent = '去 X 网页版 ↗';
          compose.hidden = false;
          hint.textContent = '此设备无法分享该附件。' + webHint;
          return;
        }
        if (!navigator.userActivation?.isActive) {
          share.textContent = '打开分享面板';
          hint.textContent = '附件已就绪。点「打开分享面板」后选择 X。';
          return;
        }
      }
      await navigator.share({files: [file], text: entry.body});
      if (share.isConnected) hint.textContent = '请在 X 中确认文案和附件后发布。';
    } catch (error) {
      if (!share.isConnected) return;
      if (error.name === 'AbortError') {
        hint.textContent = initialHint;
      } else {
        hint.textContent = '无法打开分享面板，可重试或使用「X 网页版」。' + webHint;
      }
    } finally {
      share.disabled = false;
    }
  });
}

function renderPreview(entry) {
  const area = get('preview');
  if (!entry) {
    shareRequest?.abort();
    area.replaceChildren(empty('选择一条选题查看详情。'));
    shownId = undefined;
    return;
  }
  if (shownId === entry.id) {
    updateActions(area, entry);
    return;
  }
  shareRequest?.abort();
  shownId = entry.id;
  const detail = get('detail-template').content.firstElementChild.cloneNode(true);
  const query = (selector) => detail.querySelector(selector);
  query('.back').addEventListener('click', closeDetail);
  query('.previous').addEventListener('click', () => moveSelection(-1));
  query('.next').addEventListener('click', () => moveSelection(1));
  query('.detail-title').textContent = entry.title;
  query('.detail-topic').textContent = entry.topic;
  query('.detail-format').textContent = formatLabel(entry.media);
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
  query('.body-text').textContent = shortBody(entry);
  const removal = query('.remove-pick');
  const refresh = query('.refresh-picks');
  removal.href = removeURL(entry, batchDate);
  removal.addEventListener('click', () => {
    refresh.hidden = false;
    inform('在 GitHub 提交请求，站点更新后可点「刷新选题」查看结果。');
  });
  refresh.addEventListener('click', () => location.reload());
  if (entry.url) {
    const official = query('.official');
    official.href = entry.url;
    official.textContent = entry.url;
  } else {
    query('.official').hidden = true;
  }
  const references = sourcesFor(entry);
  showReason(detail, entry, references);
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
  const postFile = postAttachment(entry);
  configureCompose(detail, entry, postFile);
  if (entry.media) {
    const attachment = entry.media;
    const view = query('.media-view');
    const videoPath = attachment.preview_video || (attachment.type === 'video' ? attachment.path : '');
    const poster = attachment.preview_video ? attachment.path : attachment.poster;
    const media = document.createElement(videoPath ? 'video' : 'img');
    if (videoPath) {
      media.controls = !poster;
      if (poster) {
        media.poster = poster;
        const cover = new Image();
        cover.onload = () => {
          if (cover.naturalHeight) media.style.aspectRatio = cover.naturalWidth + ' / ' + cover.naturalHeight;
        };
        cover.src = poster;
      }
      media.preload = poster ? 'none' : 'metadata';
      media.playsInline = true;
      media.setAttribute('aria-label', entry.title + '的视频预览');
    } else {
      media.alt = entry.title + '的素材预览';
    }
    media.addEventListener('error', () => {
      const caption = document.createElement('p');
      caption.textContent = attachment.preview_video ? '视频暂时无法播放，可打开作者原帖。' : '素材暂时无法预览，可尝试下载原附件。';
      view.replaceChildren(caption);
    });
    view.append(media);
    if (videoPath && poster) {
      const play = document.createElement('button');
      play.type = 'button';
      play.className = 'play-preview';
      play.setAttribute('aria-label', '播放视频：' + entry.title);
      play.addEventListener('click', () => {
        media.src = videoPath;
        media.controls = true;
        play.remove();
        media.tabIndex = 0;
        media.focus({preventScroll: true});
        media.play().catch(() => { /* Native controls allow another attempt. */ });
      }, {once: true});
      view.append(play);
    } else {
      media.src = videoPath || attachment.path;
    }
    view.hidden = false;
    const download = query('.download');
    download.href = postFile.path;
    download.download = postFile.filename;
    download.textContent = postFile.video ? '下载原片 ↓' : '下载附件 ↓';
    const mediaSource = query('.media-source');
    mediaSource.href = attachment.source;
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
  const index = visible.findIndex(item => item.id === entry.id);
  root.querySelector('.position').textContent = (index + 1) + ' / ' + visible.length;
  root.querySelector('.previous').disabled = index <= 0;
  root.querySelector('.next').disabled = index >= visible.length - 1;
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

function searchableText(entry) {
  const references = sourcesFor(entry).flatMap(source => [source.label, source.url]);
  return [entry.title, entry.topic, entry.body, categoryLabel(entry), formatLabel(entry.media),
    entry.url, entry.repository?.url, entry.media?.source, ...references].filter(Boolean).join('\n').normalize('NFKC').toLowerCase();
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
    history.back();
    return;
  }
  for (const option of get('state-filter').options) {
    option.textContent = statusTitles[option.value] + ' · ' + candidates.filter(entry => matchesState(entry, option.value)).length;
  }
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
  get('clear-filters').hidden = !filtered;
  get('count').textContent = (filtered ? visible.length + ' / ' + entries.length : entries.length) + ' 条';
  if (visible.length) {
    get('list').replaceChildren(...visible.map(card));
  } else if (entries.length) {
    get('list').replaceChildren(empty('当前筛选没有匹配的选题。'));
  } else {
    get('list').replaceChildren(empty('这期暂时没有达标选题。'));
  }
  writeRoute();
  showPreview();
  if (previousId !== selectedId && (mobileDetail || focusInDetail)) {
    const target = selectedId ? get('preview').querySelector('h2') : get('clear-filters');
    target?.focus({preventScroll: true});
    if (mobileDetail) window.scrollTo(0, 0);
  }
}

async function load() {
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
    entries = batch.items;
    searchIndex.clear();
    for (const entry of entries) searchIndex.set(entry.id, searchableText(entry));
    readRoute();
    batchLoaded = true;
    batchDate = batch.date;
    batchEdition = batch.updated_at;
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
get('clear-filters').addEventListener('click', clearFilters);
mobile.addEventListener('change', showPreview);
window.addEventListener('popstate', () => {
  const leaving = detailRequested;
  readRoute();
  render();
  if (mobile.matches && leaving && !detailRequested) {
    focusList(history.state?.picksFocus || selectedId, history.state?.picksScroll || 0);
  }
});
window.addEventListener('storage', event => {
  if (event.key !== storageKey && event.key !== null) return;
  try { flags = readFlags(); } catch { return; }
  render();
});
load();
